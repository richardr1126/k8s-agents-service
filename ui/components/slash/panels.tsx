"use client";

import { useMutation, useQueryClient } from "@tanstack/react-query";
import { FoldVerticalIcon, SquareIcon } from "lucide-react";
import type { FC } from "react";
import { useChat } from "@/components/custom-runtime-provider";
import { stopJob } from "@/components/job-card";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Spinner } from "@/components/ui/spinner";
import { contextKey } from "@/lib/queries";
import { formatTokens, type SlashCommand } from "@/lib/slash";
import type { RunningJob } from "@/lib/types";
import { useThreadContext } from "./compaction-divider";

export type Panel = "context" | "jobs" | "help";

const ContextPanel: FC<{ onCompact: () => void; busy: boolean }> = ({ onCompact, busy }) => {
  const { data, error } = useThreadContext();
  const { modelId, threads, threadId } = useChat();
  if (error && !data) return <p className="text-destructive text-sm">{error.message}</p>;
  if (!data) {
    if (threads?.some((t) => t.id === threadId)) return <Spinner className="size-4" />;
    return <p className="text-muted-foreground text-sm">Nothing here yet. Send a message first.</p>;
  }
  const share = Math.min(100, (data.usedTokens / data.triggerTokens) * 100);
  return (
    <div className="grid gap-4 text-sm">
      <div className="grid gap-1.5">
        <div className="flex justify-between gap-3">
          <span>
            About {formatTokens(data.usedTokens)} of {formatTokens(data.triggerTokens)} tokens
          </span>
          <span className="text-muted-foreground tabular-nums">{Math.round(share)}%</span>
        </div>
        <div
          role="meter"
          aria-label="Context used"
          aria-valuenow={Math.round(share)}
          aria-valuemin={0}
          aria-valuemax={100}
          className="bg-muted h-2 overflow-hidden rounded-full"
        >
          <div className="bg-primary h-full rounded-full" style={{ width: `${share}%` }} />
        </div>
        <p className="text-muted-foreground text-xs">
          {data.supported
            ? `At ${formatTokens(data.triggerTokens)} the older part is summarized by itself.`
            : "This chat's agent doesn't compact."}{" "}
          {modelId} takes up to {formatTokens(data.windowTokens)}.
        </p>
      </div>
      <p className="text-muted-foreground">
        {data.compactions.length === 0
          ? "Not compacted yet."
          : `Compacted ${data.compactions.length === 1 ? "once" : `${data.compactions.length} times`}.`}{" "}
        {data.jobs.length > 0 && `${data.jobs.length} background ${data.jobs.length === 1 ? "job" : "jobs"} running.`}
      </p>
      {data.supported && (
        <Button size="sm" variant="outline" className="justify-self-start" disabled={busy} onClick={onCompact}>
          <FoldVerticalIcon />
          Compact now
        </Button>
      )}
    </div>
  );
};

const JobRow: FC<{ job: RunningJob }> = ({ job }) => {
  const queryClient = useQueryClient();
  const { threadId } = useChat();
  const stop = useMutation({
    mutationFn: () => stopJob(job.id),
    onSuccess: (updated) => {
      queryClient.setQueryData(["job", job.id], updated);
      void queryClient.invalidateQueries({ queryKey: contextKey(threadId) });
    },
  });
  return (
    <li className="flex items-center gap-3 py-2">
      <Spinner className="text-muted-foreground size-3.5 shrink-0" />
      <div className="min-w-0 flex-1">
        <p className="truncate font-medium">{job.workflow}</p>
        <p className="text-muted-foreground truncate text-xs">
          {stop.error?.message ?? (stop.isPending || stop.isSuccess ? "Stopping…" : job.progress || "Starting…")}
        </p>
      </div>
      <Button
        size="icon-sm"
        variant="ghost"
        aria-label={`Stop ${job.workflow}`}
        disabled={stop.isPending || stop.isSuccess}
        onClick={() => stop.mutate()}
      >
        <SquareIcon className="size-3 fill-current" />
      </Button>
    </li>
  );
};

const JobsPanel: FC = () => {
  const { data, error, isFetching } = useThreadContext({ refetchInterval: 3000 });
  if (error && !data) return <p className="text-destructive text-sm">{error.message}</p>;
  if (!data && isFetching) return <Spinner className="size-4" />;
  if (!data?.jobs.length) return <p className="text-muted-foreground text-sm">No background jobs are running in this chat.</p>;
  return (
    <ul className="divide-y text-sm">
      {data.jobs.map((job) => (
        <JobRow key={job.id} job={job} />
      ))}
    </ul>
  );
};

const CommandList: FC<{ commands: readonly SlashCommand[] }> = ({ commands }) => (
  <ul className="grid gap-2">
    {commands.map((c) => (
      <li key={c.name} className="grid gap-x-3 sm:grid-cols-[11rem_1fr]">
        <code className="text-[13px]">
          /{c.name} {c.arg && <span className="text-muted-foreground">{c.arg}</span>}
        </code>
        <span className="text-muted-foreground line-clamp-2">{c.description}</span>
      </li>
    ))}
  </ul>
);

const TITLES: Record<Panel, [string, string]> = {
  context: ["Context", "How much of the conversation the assistant reads each time."],
  jobs: ["Background jobs", "Running in this chat. Compacting doesn't affect them."],
  help: ["Commands", "Type / in the message box. Start with // to send a slash as text."],
};

export const SlashPanel: FC<{
  panel: Panel | null;
  onClose: () => void;
  commands: readonly SlashCommand[];
  skills: readonly SlashCommand[];
  onCompact: () => void;
  busy: boolean;
}> = ({ panel, onClose, commands, skills, onCompact, busy }) => (
  <Dialog open={panel !== null} onOpenChange={(open) => !open && onClose()}>
    {panel && (
      <DialogContent className="max-h-[85dvh] overflow-y-auto sm:max-w-xl">
        <DialogHeader>
          <DialogTitle>{TITLES[panel][0]}</DialogTitle>
          <DialogDescription>{TITLES[panel][1]}</DialogDescription>
        </DialogHeader>
        {panel === "context" && <ContextPanel onCompact={onCompact} busy={busy} />}
        {panel === "jobs" && <JobsPanel />}
        {panel === "help" && (
          <div className="grid gap-4 text-sm">
            <CommandList commands={commands} />
            {skills.length > 0 && (
              <>
                <h3 className="font-medium">Skills, sent to the assistant</h3>
                <CommandList commands={skills} />
              </>
            )}
          </div>
        )}
      </DialogContent>
    )}
  </Dialog>
);
