/** The message box's slash commands: what they are, and how a message is read as one. */

import type { Catalog } from "@/lib/commands";

export type SlashCommand = {
  name: string;
  description: string;
  /** How its argument shows in the menu. */
  arg?: string;
  /** It does nothing without the argument, so picking it waits for one. */
  needsArg?: boolean;
};

/** App actions. They run here and aren't sent to the assistant. */
export const COMMANDS: readonly SlashCommand[] = [
  { name: "compact", arg: "[what to keep]", description: "Replace older messages with a summary, for the assistant only" },
  { name: "context", description: "See how full the conversation is" },
  { name: "new", description: "Start a new chat" },
  { name: "undo", description: "Take back your last message and its reply" },
  { name: "retry", description: "Answer your last message again" },
  { name: "model", arg: "<name>", needsArg: true, description: "Switch the model" },
  { name: "mode", arg: "<name>", needsArg: true, description: "Switch the mode" },
  { name: "rename", arg: "[title]", description: "Rename this chat" },
  { name: "jobs", description: "See and stop background jobs" },
  { name: "export", description: "Download this chat as Markdown" },
  { name: "mcp", description: "Manage MCP servers" },
  { name: "settings", description: "Open settings" },
  { name: "help", description: "List every command" },
];

/** The assistant's skills as commands. These are sent: the assistant uses the skill they name. */
export function skillCommands(catalog: Catalog | undefined): SlashCommand[] {
  return (catalog ?? [])
    .filter((s) => !COMMANDS.some((c) => c.name === s.name))
    .map((s) => ({ name: s.name, arg: "<request>", needsArg: true, description: s.description }));
}

export type Parsed = { name: string; arg: string };

/** The command a message starts with; null for ordinary text, such as a path like `/etc/hosts`. */
export function parseSlash(text: string): Parsed | null {
  const match = text.trim().match(/^\/([a-z][a-z0-9-]*)(?:\s+([\s\S]*))?$/i);
  return match ? { name: match[1]!.toLowerCase(), arg: (match[2] ?? "").trim() } : null;
}

/** `//text` sends `/text` as it is; null when the message isn't written that way. */
export function literalSlash(text: string): string | null {
  return /^\s*\/\/[a-z]/i.test(text) ? text.trimStart().slice(1) : null;
}

/** An exact match first, then entries whose name starts with what was typed, then those with a later word that does, then any that hold it. */
export function filterByName<T extends { name: string }>(items: readonly T[], query: string): T[] {
  const q = query.toLowerCase();
  const rank = ({ name }: T) => {
    const n = name.toLowerCase();
    if (n === q) return -1;
    if (n.startsWith(q)) return 0;
    if (n.split(/[^a-z0-9]+/).some((word) => word.startsWith(q))) return 1;
    return n.includes(q) ? 2 : 3;
  };
  return items
    .map((item) => ({ item, rank: rank(item) }))
    .filter((r) => r.rank < 3)
    .sort((a, b) => a.rank - b.rank)
    .map((r) => r.item);
}

function distance(a: string, b: string): number {
  let row = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const next = [i];
    for (let j = 1; j <= b.length; j++) {
      next[j] = Math.min(row[j]! + 1, next[j - 1]! + 1, row[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    row = next;
  }
  return row[b.length]!;
}

/** The command most likely meant by a name that isn't one, or null when none is close. */
export function suggestName(name: string, names: readonly string[]): string | null {
  const best = names.map((n) => ({ n, d: distance(name, n) })).sort((a, b) => a.d - b.d)[0];
  if (best && best.d <= Math.max(1, Math.floor(name.length / 3))) return best.n;
  return (name.length > 1 && names.find((n) => n.startsWith(name))) || null;
}

/** The one entry an argument names: exactly, else the only one it matches. */
export function pick<T extends { name: string }>(items: readonly T[], query: string): T | null {
  const exact = items.find((i) => i.name.toLowerCase() === query.toLowerCase());
  const matches = filterByName(items, query);
  return exact ?? (matches.length === 1 ? matches[0]! : null);
}

type ExportMessage = {
  role: string;
  content: readonly { type: string; text?: string; toolName?: string; args?: unknown }[];
};

/** The conversation as Markdown: what was said, and the commands the assistant ran. */
export function exportMarkdown(title: string, messages: readonly ExportMessage[]): string {
  const blocks = [`# ${title.replace(/\s+/g, " ").trim() || "Chat"}`];
  let speaker = "";
  for (const message of messages) {
    const parts = message.content.flatMap((part) => {
      if (part.type === "text" && part.text?.trim()) return [part.text.replace(/^(?:[ \t]*\n)+|\s+$/g, "")];
      if (part.type !== "tool-call") return [];
      const command = (part.args as { command?: unknown } | undefined)?.command;
      const call = part.toolName === "run" && typeof command === "string" ? command : (part.toolName ?? "tool");
      // Longer than any run of backticks inside, so the fence holds.
      const fence = "`".repeat(Math.max(3, ...(call.match(/`+/g) ?? []).map((run) => run.length + 1)));
      return [`${fence}\n${call}\n${fence}`];
    });
    if (message.role !== "user" && message.role !== "assistant") continue;
    if (parts.length === 0) continue;
    const isJob = message.role === "user" && parts[0]!.startsWith("<job-event");
    const name = isJob ? "Background job" : message.role === "user" ? "You" : "Assistant";
    if (name !== speaker) blocks.push(`## ${name}`);
    speaker = name;
    blocks.push(...parts);
  }
  return `${blocks.join("\n\n")}\n`;
}

/** 12,345 tokens as "12.3k"; 1,000,000 as "1M". */
export function formatTokens(n: number): string {
  if (n < 1000) return String(n);
  const [value, unit] = n < 999_500 ? [n / 1000, "k"] : [n / 1_000_000, "M"];
  return `${value >= 100 ? Math.round(value) : Number(value.toFixed(1))}${unit}`;
}
