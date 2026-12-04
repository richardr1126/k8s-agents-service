"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { AlertTriangleIcon, CheckCircle2Icon, ChevronDownIcon, CircleStopIcon, HourglassIcon, SquareIcon } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { useChat } from "@/components/custom-runtime-provider";
import { MarkdownString } from "@/components/assistant-ui/markdown-string";
import { isPodcast, PodcastView } from "@/components/podcast-view";
import { ToolRow, toolSpacing, type ToolProps } from "@/components/assistant-ui/tool-fallback";
import { commandView, useCall } from "@/components/command-view";
import { Fold } from "@/components/ui/fold";
import { Spinner } from "@/components/ui/spinner";
import { cn } from "@/lib/utils";
import { callTitle } from "@/lib/commands";

export type Job = {
  id: string;
  workflow: string;
  thread_id: string | null;
  status: "running" | "done" | "error" | "stopped";
  /** Someone asked for it to stop; it stops within a few seconds. */
  stop_requested?: "user" | "agent" | "cascade" | null;
  progress: string;
  result: string | null;
  error: string | null;
  data: Record<string, unknown>;
  /** The agent has been told how the job ended. */
  notified: boolean;
  /** The backend is replying to this job on its thread, or about to. */
  answering?: boolean;
  created_at: string;
  updated_at: string;
};

const JOB_ID = /Started background job `(job-[a-f0-9]{12})`/;

/** Jobs whose reply this page has shown, so a card remounted by the reload doesn't reload again. */
const shown = new Set<string>();

/**
 * When the job ends, the backend replies to it on its thread. While it does, the
 * conversation takes no messages; once the reply is saved, the thread reloads to show it.
 */
function useFollowUp(job: Job | undefined) {
  const { setAnswering, reloadThread } = useChat();
  // Saw the job before the agent heard about it, so its reply is news to this page.
  const live = useRef(false);
  useEffect(() => {
    if (!job?.thread_id) return;
    if (job.status === "running" || job.answering || !job.notified) live.current = true;
    if (job.status === "running") return;
    setAnswering(job.id, job.answering ? job.thread_id : null);
    if (!job.answering && job.notified && live.current && !shown.has(job.id)) {
      shown.add(job.id);
      reloadThread(job.thread_id);
    }
  }, [job, setAnswering, reloadThread]);
  const id = job?.id;
  useEffect(() => () => void (id && setAnswering(id, null)), [id, setAnswering]);
}

/** Polls left after a job ends unanswered: the backend may be about to start its reply. */
const SETTLE_POLLS = 3;

/** The job id a tool result started, if it started one. */
export function jobIdOf(result: unknown): string | null {
  return typeof result === "string" ? (result.match(JOB_ID)?.[1] ?? null) : null;
}

async function fetchJob(id: string): Promise<Job> {
  const res = await fetch(`/api/jobs/${encodeURIComponent(id)}`, { cache: "no-store" });
  if (!res.ok) throw new Error(res.status === 404 ? "This job is gone." : `Couldn't load the job (HTTP ${res.status}).`);
  return (await res.json()) as Job;
}

export async function stopJob(id: string): Promise<Job> {
  const res = await fetch(`/api/jobs/${encodeURIComponent(id)}/stop`, { method: "POST", cache: "no-store" });
  if (!res.ok) throw new Error(res.status === 404 ? "This job is gone." : "Couldn't stop the job.");
  return (await res.json()) as Job;
}

function elapsedText(job: Job): string {
  const s = Math.max(0, Math.round((Date.parse(job.updated_at) - Date.parse(job.created_at)) / 1000));
  return s < 90 ? `${s}s` : `${Math.round(s / 60)} min`;
}

/** A background job: live progress while it runs, with a stop button, then its result. */
export function JobCard({ id, title }: { id: string; title: string }) {
  const queryClient = useQueryClient();
  const settle = useRef(SETTLE_POLLS);
  const { data: job, error } = useQuery({
    queryKey: ["job", id],
    queryFn: () => fetchJob(id),
    refetchInterval: (q) => {
      const data = q.state.data;
      if (!data || data.status === "running") return 2500;
      if (data.answering) return 2000;
      // Unanswered: a reply may be starting, or it waits for the user's next message (over the hourly cap).
      if (!data.notified && settle.current > 0) {
        settle.current -= 1;
        return 1500;
      }
      return false;
    },
    retry: 1,
  });
  useFollowUp(job);
  const stop = useMutation({
    mutationFn: () => stopJob(id),
    onSuccess: (updated) => queryClient.setQueryData(["job", id], updated),
  });
  const [open, setOpen] = useState<boolean | null>(null);
  const status = error ? "error" : (job?.status ?? "running");
  const expanded = open ?? status === "done";
  const stopping = status === "running" && Boolean(job?.stop_requested || stop.isPending || stop.isSuccess);

  return (
    <div className="overflow-hidden rounded-lg border border-border/70 text-sm">
      <div className="flex min-w-0 items-center transition-colors hover:bg-muted/40">
        <button
          type="button"
          onClick={() => setOpen(!expanded)}
          aria-expanded={expanded}
          className="flex min-w-0 flex-1 items-center gap-2 py-2 pl-3 text-left"
        >
          {status === "running" ? (
            <HourglassIcon className="text-brand size-4 shrink-0" />
          ) : status === "done" ? (
            <CheckCircle2Icon className="size-4 shrink-0 text-green-600 dark:text-green-400" />
          ) : status === "stopped" ? (
            <CircleStopIcon className="size-4 shrink-0 text-muted-foreground" />
          ) : (
            <AlertTriangleIcon className="text-destructive size-4 shrink-0" />
          )}
          <span className="shrink-0 font-medium">{title}</span>
          <span className="min-w-0 truncate text-xs text-muted-foreground">
            {error
              ? error.message
              : stop.error
                ? stop.error.message
                : stopping
                  ? "Stopping…"
                  : status === "running"
                    ? `${(job?.progress ?? "Starting").replace(/…$/, "")}…`
                    : status === "error"
                      ? (job?.error ?? "Failed")
                      : status === "stopped"
                        ? `Stopped after ${job ? elapsedText(job) : "a while"}`
                        : `Done in ${job ? elapsedText(job) : ""}`}
          </span>
          <span className="ml-auto flex shrink-0 items-center pl-1 text-muted-foreground">
            {status === "running" ? (
              <Spinner className="size-3.5" />
            ) : (
              <ChevronDownIcon className={cn("size-3.5 transition-transform duration-300", expanded && "rotate-180")} />
            )}
          </span>
        </button>
        {status === "running" && job && (
          <button
            type="button"
            onClick={() => stop.mutate()}
            disabled={stopping}
            aria-label={`Stop ${title}`}
            title="Stop"
            className="mx-1.5 flex size-7 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors enabled:hover:bg-muted enabled:hover:text-foreground disabled:opacity-50"
          >
            <SquareIcon className="size-3 fill-current" />
          </button>
        )}
      </div>
      {job?.status === "done" && (
        <Fold open={expanded}>
          <div className="space-y-3 border-t border-dashed border-border/70 px-3 py-3">
            {isPodcast(job.data.podcast) && <PodcastView podcast={job.data.podcast} />}
            {job.result && (
              <div className="max-h-[32rem] overflow-y-auto text-[15px] leading-7 [&_h1]:mb-3 [&_h1]:text-xl [&_h2]:mb-2 [&_h2]:mt-5 [&_h2]:text-lg [&_h3]:mt-4 [&_h3]:text-base">
                <MarkdownString>{job.result}</MarkdownString>
              </div>
            )}
          </div>
        </Fold>
      )}
    </div>
  );
}

const TITLES: Record<string, string> = {
  "research deep": "Research report",
  "papers podcast": "Podcast episode",
};

/**
 * A command (or an older tool call): a job card when it started a background job,
 * else a row with its skill's icon and name. Tools that aren't commands get a plain row.
 */
export const CommandRow = (props: ToolProps) => {
  const call = useCall(props.toolName, props.args);
  const id = jobIdOf(props.result);
  if (call && id) {
    const workflow = call.workflow?.id ?? call.words.slice(0, 2).join(" ");
    return (
      <div data-tool className={cn(toolSpacing, "mb-2")}>
        <JobCard id={id} title={TITLES[workflow] ?? callTitle(call).label} />
      </div>
    );
  }
  return <ToolRow {...props} view={call ? commandView(call) : undefined} />;
};
