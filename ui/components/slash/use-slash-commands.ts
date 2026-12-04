"use client";

import { useAui } from "@assistant-ui/react";
import { useQueryClient } from "@tanstack/react-query";
import { useRouter } from "next/navigation";
import { useMemo, useState } from "react";
import { toast } from "sonner";
import { useCatalog } from "@/components/command-view";
import { useChat } from "@/components/custom-runtime-provider";
import { useDialogs } from "@/components/dialogs";
import { modesOf, splitMode } from "@/lib/modes";
import { contextKey } from "@/lib/queries";
import { COMMANDS, exportMarkdown, parseSlash, pick, skillCommands, suggestName, type Parsed } from "@/lib/slash";
import type { Panel } from "./panels";

const NO_SKILLS: ReturnType<typeof skillCommands> = [];

function textOf(content: readonly { type: string; text?: string }[]) {
  return content.map((p) => (p.type === "text" ? (p.text ?? "") : "")).join("");
}

function download(name: string, text: string) {
  const url = URL.createObjectURL(new Blob([text], { type: "text/markdown" }));
  const link = Object.assign(document.createElement("a"), { href: url, download: name });
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 0);
}

/** The slash commands that apply now, and running them. */
export function useSlashCommands() {
  const chat = useChat();
  const aui = useAui();
  const router = useRouter();
  const queryClient = useQueryClient();
  const { confirm, prompt } = useDialogs();
  const catalog = useCatalog();
  const [panel, setPanel] = useState<Panel | null>(null);
  const { serviceInfo, agentId, threadId, threads } = chat;

  // Only the assistant has skills to run.
  const isAssistant = splitMode(agentId).agentId === "assistant";
  const skills = useMemo(() => (isAssistant ? skillCommands(catalog) : NO_SKILLS), [isAssistant, catalog]);
  const models = useMemo(() => serviceInfo.models.map((name) => ({ name, value: name, description: "" })), [serviceInfo]);
  const modes = useMemo(
    () => modesOf(serviceInfo, agentId).map((m) => ({ name: m.label, value: m.key, description: m.description })),
    [serviceInfo, agentId],
  );

  const open = (next: Panel) => {
    void queryClient.invalidateQueries({ queryKey: contextKey(threadId) });
    setPanel(next);
  };

  /** Why the conversation can't be changed right now, if it can't. */
  const blocked = () => {
    if (aui.thread().getState().isRunning) return "Wait for the reply to finish, or stop it first.";
    if (chat.answering) return "Wait for the reply to the background job.";
    if (chat.compacting) return "The conversation is being compacted.";
    return null;
  };
  const guard = () => {
    const reason = blocked();
    if (reason) toast.error(reason);
    return !reason;
  };
  const attempt = async (action: () => Promise<void>) => {
    try {
      await action();
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "That didn't work. Try again.");
    }
  };

  const compact = (instructions: string) => {
    if (!guard()) return;
    if (chat.limitMessage) return void toast.error(chat.limitMessage);
    if (!threads?.some((t) => t.id === threadId)) return void toast.error("There's nothing to compact yet.");
    void attempt(async () => {
      await chat.compact(instructions);
      toast.success("Conversation compacted");
    });
  };

  /** The user's last message, and whether a job's reply came after it. */
  const lastTurn = () => {
    const users = aui.thread().getState().messages.filter((m) => m.role === "user");
    const isJob = (m: (typeof users)[number]) => textOf(m.content).startsWith("<job-event");
    const last = users.findLast((m) => !isJob(m));
    return { id: last?.id, jobAfter: users.length > 0 && isJob(users.at(-1)!) };
  };

  const undo = () => {
    if (!guard()) return;
    const { id, jobAfter } = lastTurn();
    if (!id) return void toast.error("There's no message to undo.");
    void attempt(async () => {
      const ok = await confirm({
        title: "Undo your last message?",
        description: `It and its reply${jobAfter ? ", and the replies to background jobs since," : ""} will be removed. Its text goes back into the message box.`,
        confirmLabel: "Undo",
        destructive: true,
      });
      // The conversation may have moved on while the question was open.
      if (!ok || !guard()) return;
      await chat.undo(id);
    });
  };

  const retry = () => {
    if (!guard()) return;
    if (chat.limitMessage) return void toast.error(chat.limitMessage);
    const { id, jobAfter } = lastTurn();
    if (!id) return void toast.error("There's no message to answer again.");
    if (jobAfter) return void toast.error("The last reply is to a background job, so it can't be retried.");
    void attempt(() => chat.regenerate(id));
  };

  const rename = (title: string) => {
    const row = threads?.find((t) => t.id === threadId);
    if (!row) return void toast.error("Send a message first, then rename the chat.");
    void attempt(async () => {
      const next =
        title ||
        (await prompt({
          title: "Rename conversation",
          defaultValue: row.title,
          placeholder: "Conversation name",
          confirmLabel: "Rename",
          maxLength: 200,
        }));
      if (!next || next === row.title) return;
      await aui.threads().item({ id: threadId }).rename(next);
      toast.success("Conversation renamed");
    });
  };

  const exportChat = () => {
    const { messages } = aui.thread().getState();
    if (messages.length === 0) return void toast.error("There's nothing to export yet.");
    const title = threads?.find((t) => t.id === threadId)?.title ?? "Chat";
    const name = title.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 60) || "chat";
    download(`${name}.md`, exportMarkdown(title, messages as Parameters<typeof exportMarkdown>[1]));
  };

  const select = (kind: "model" | "mode", query: string) => {
    if (!guard()) return;
    const found = pick(kind === "model" ? models : modes, query);
    if (!found) return void toast.error(`No single ${kind} matches "${query}".`);
    if (kind === "model") chat.setModelId(found.value);
    else chat.setAgentId(found.value);
    toast.success(`Switched to ${found.name}`);
  };

  const actions: Record<string, (arg: string) => void> = {
    compact,
    context: () => open("context"),
    new: () => void aui.threads().switchToNewThread(),
    undo,
    retry,
    model: (arg) => select("model", arg),
    mode: (arg) => select("mode", arg),
    rename,
    jobs: () => open("jobs"),
    export: exportChat,
    mcp: () => router.push("/settings#mcp"),
    settings: () => router.push("/settings"),
    help: () => open("help"),
  };

  /** Runs an app command and clears the message box. */
  const run = ({ name, arg }: Parsed) => {
    if (!arg && COMMANDS.find((c) => c.name === name)?.needsArg) {
      // The menu lists what to pick from.
      aui.composer().setText(`/${name} `);
      return;
    }
    aui.composer().setText("");
    actions[name]?.(arg);
  };

  /** What a message is: an app command to run, an unknown one, or a message to send (null). */
  const read = (text: string): { parsed: Parsed; known: boolean } | null => {
    const parsed = parseSlash(text);
    if (!parsed) return null;
    if (Object.hasOwn(actions, parsed.name)) return { parsed, known: true };
    if (skills.some((s) => s.name === parsed.name)) return null;
    return { parsed, known: false };
  };

  const refuse = (name: string) => {
    const close = suggestName(name, [...COMMANDS, ...skills].map((c) => c.name));
    toast.error(
      close ? `There's no /${name}. Did you mean /${close}?` : `There's no /${name}. Type / to see the commands, or // to send it as text.`,
    );
  };

  return { commands: COMMANDS, skills, models, modes, run, read, refuse, panel, setPanel, compact, busy: Boolean(chat.compacting) };
}

export type SlashCommands = ReturnType<typeof useSlashCommands>;
