"use client";

import { useAuiState } from "@assistant-ui/react";
import { useQuery } from "@tanstack/react-query";
import { ChevronDownIcon, FoldVerticalIcon } from "lucide-react";
import { useState, type FC } from "react";
import { MarkdownString } from "@/components/assistant-ui/markdown-string";
import { useChat } from "@/components/custom-runtime-provider";
import { Fold } from "@/components/ui/fold";
import { contextQuery } from "@/lib/queries";
import { formatTokens } from "@/lib/slash";
import type { Compaction, ThreadContext } from "@/lib/types";
import { cn } from "@/lib/utils";

/** The open conversation's context; nothing until it is saved. */
export function useThreadContext(options?: { refetchInterval?: number }) {
  const { threadId, modelId, threads } = useChat();
  const saved = Boolean(threads?.some((t) => t.id === threadId));
  return useQuery({ ...contextQuery(threadId, modelId), ...options, enabled: saved, placeholderData: keepThread(threadId) });
}

/** Switching models refetches; until then the same conversation's numbers stay up. */
const keepThread =
  (threadId: string) => (previous: ThreadContext | undefined, query: { queryKey: readonly unknown[] } | undefined) =>
    query?.queryKey[1] === threadId ? previous : undefined;

const Divider: FC<{ compaction: Compaction }> = ({ compaction }) => {
  const [open, setOpen] = useState(false);
  return (
    <div data-role="compaction" className="mx-auto w-full max-w-[var(--thread-max-width)] px-[var(--thread-padding-x)] py-2 text-xs">
      <div className="text-muted-foreground flex items-center gap-3">
        <span className="bg-border h-px flex-1" />
        <button
          type="button"
          onClick={() => setOpen(!open)}
          aria-expanded={open}
          title="The assistant works from this summary; the messages above are still here for you."
          className="hover:text-foreground focus-visible:ring-ring flex items-center gap-1.5 rounded-sm outline-none focus-visible:ring-2"
        >
          <FoldVerticalIcon className="size-3.5" />
          Conversation compacted
          <span className="tabular-nums">from {formatTokens(compaction.tokensBefore)} tokens</span>
          <ChevronDownIcon className={cn("size-3.5 transition-transform", open && "rotate-180")} />
        </button>
        <span className="bg-border h-px flex-1" />
      </div>
      <Fold open={open}>
        <div className="bg-muted/40 mt-2 max-h-96 overflow-y-auto rounded-lg border px-3 py-2 text-sm leading-6">
          <MarkdownString>{compaction.summary}</MarkdownString>
        </div>
      </Fold>
    </div>
  );
};

const Dividers: FC<{ turnId: string | undefined; afterTurn: boolean }> = ({ turnId, afterTurn }) => {
  const { data } = useThreadContext();
  if (!turnId) return null;
  return data?.compactions
    .filter((c) => c.turnId === turnId && c.afterTurn === afterTurn)
    .map((c) => <Divider key={c.id} compaction={c} />);
};

/** Compactions made after the turn before this user message. */
export const CompactionsBefore: FC = () => {
  const previous = useAuiState((s) => {
    const index = s.thread.messages.findIndex((m) => m.id === s.message.id);
    return s.thread.messages.slice(0, index).findLast((m) => m.role === "user")?.id;
  });
  return <Dividers turnId={previous} afterTurn />;
};

/** Compactions made while this user message was being answered. */
export const CompactionsDuring: FC = () => {
  const id = useAuiState((s) => s.message.id);
  return <Dividers turnId={id} afterTurn={false} />;
};

/** Compactions made after the last turn. */
export const CompactionsAtEnd: FC = () => {
  const last = useAuiState((s) => s.thread.messages.findLast((m) => m.role === "user")?.id);
  return <Dividers turnId={last} afterTurn />;
};
