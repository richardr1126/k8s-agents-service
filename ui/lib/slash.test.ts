import { describe, expect, it } from "vitest";
import { exportMarkdown, filterByName, formatTokens, literalSlash, parseSlash, pick, skillCommands, suggestName, COMMANDS } from "./slash";
import { CATALOG } from "./test-catalog";

describe("parseSlash", () => {
  it("reads a command and its argument", () => {
    expect(parseSlash("/compact")).toEqual({ name: "compact", arg: "" });
    expect(parseSlash("  /Compact keep the\nnumbers ")).toEqual({ name: "compact", arg: "keep the\nnumbers" });
  });
  it.each(["/etc/hosts is broken", "/", "/ hi", "hi /compact", "//compact", "/2024", "/a.txt", ""])("leaves %j as text", (text) =>
    expect(parseSlash(text)).toBeNull(),
  );
});

it("sends a doubled slash as one", () => {
  expect(literalSlash("//compact now")).toBe("/compact now");
  expect(literalSlash("/compact")).toBeNull();
  expect(literalSlash("// a comment")).toBeNull();
});

it("matches by the start of a name, then of its words, then inside it", () => {
  const items = ["openai/gpt-mini", "google/mini", "mini", "gemini"].map((name) => ({ name }));
  expect(filterByName(items, "mini").map((i) => i.name)).toEqual(["mini", "openai/gpt-mini", "google/mini", "gemini"]);
  expect(filterByName(COMMANDS, "mode")[0]?.name).toBe("mode");
  expect(filterByName(items, "zzz")).toEqual([]);
});

it("picks one entry, and none when it isn't clear which", () => {
  const items = [{ name: "a/one" }, { name: "a/one-mini" }, { name: "two" }];
  expect(pick(items, "a/one")?.name).toBe("a/one");
  expect(pick(items, "two")?.name).toBe("two");
  expect(pick(items, "one")).toBeNull();
});

it("suggests a close command only", () => {
  const names = COMMANDS.map((c) => c.name);
  expect(suggestName("compct", names)).toBe("compact");
  expect(suggestName("comp", names)).toBe("compact");
  expect(suggestName("frobnicate", names)).toBeNull();
});

it("lists the skills, and an app command wins over a skill of its name", () => {
  const catalog = [...CATALOG, { name: "jobs", description: "", ui: {}, workflows: [] }];
  const names = skillCommands(catalog).map((c) => c.name);
  expect(names).toContain("github");
  expect(names).not.toContain("jobs");
});

it("exports the conversation", () => {
  const text = (t: string) => ({ type: "text", text: t });
  expect(
    exportMarkdown("My  chat", [
      { role: "user", content: [text("hi")] },
      { role: "assistant", content: [{ type: "reasoning", text: "hmm" }, { type: "tool-call", toolName: "run", args: { command: "web read `x```y" } }] },
      { role: "assistant", content: [text("done")] },
      { role: "user", content: [text('<job-event job="j">ended</job-event>')] },
    ]),
  ).toBe("# My chat\n\n## You\n\nhi\n\n## Assistant\n\n````\nweb read `x```y\n````\n\ndone\n\n## Background job\n\n<job-event job=\"j\">ended</job-event>\n");
});

it("shortens token counts", () => {
  expect([950, 12_345, 150_000, 999_600, 1_048_576].map(formatTokens)).toEqual(["950", "12.3k", "150k", "1M", "1M"]);
});
