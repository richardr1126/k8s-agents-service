"use client";

import { useAgUiRuntime, type AgUiAssistantRuntime, type UseAgUiThreadListAdapter } from "@assistant-ui/react-ag-ui";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import { LiveAgent } from "@/components/runtime/live-agent";
import { splitMode } from "@/lib/modes";
import { contextKey, historyQuery, threadsQuery } from "@/lib/queries";
import type { ThreadRow } from "@/lib/types";
import { HAD_THREADS_COOKIE } from "@/lib/utils";

/** Thrown for a 429 from the proxy, so the thread shows the limit message instead of a raw HTTP error. */
export class RunLimitError extends Error {}

async function proxyFetch(url: string, init: RequestInit) {
  const res = await fetch(url, init);
  if (res.status !== 429) return res;
  const body = (await res.json().catch(() => ({}))) as { message?: string };
  throw new RunLimitError(body.message ?? "You've reached your run limit. Try again later.");
}

/** Reverts the thread to just before a user message; resolves that message's text. */
async function revertThread(threadId: string, messageId: string): Promise<string> {
  const res = await fetch(`/api/threads/${encodeURIComponent(threadId)}/revert`, {
    method: "POST",
    body: JSON.stringify({ messageId }),
  });
  if (!res.ok) throw new Error(`Could not revert the conversation (HTTP ${res.status})`);
  return ((await res.json()) as { text: string }).text;
}

async function compactThread(threadId: string, model: string, instructions: string): Promise<void> {
  const res = await fetch(`/api/threads/${encodeURIComponent(threadId)}/compact`, {
    method: "POST",
    body: JSON.stringify({ model, instructions }),
  });
  if (res.ok) return;
  const body = (await res.json().catch(() => null)) as { error?: string } | null;
  throw new Error(body?.error ?? `Could not compact the conversation (HTTP ${res.status})`);
}

type RunStatus = { running: boolean; after?: string | null };

/** Whether the conversation has a reply running on the server, and the message it started from. */
async function runStatus(threadId: string): Promise<RunStatus> {
  const res = await fetch(`/api/threads/${encodeURIComponent(threadId)}/run`, { cache: "no-store" }).catch(() => null);
  return res?.ok ? ((await res.json()) as RunStatus) : { running: false };
}

/**
 * The stored conversation up to the message the running reply started from: joining
 * the reply streams the rest again, so the part already saved mustn't show twice.
 */
function beforeRun<T extends { id: string }>(messages: readonly T[], after: string | null | undefined): T[] | null {
  if (!after) return null;
  const end = messages.findIndex((m) => m.id === after);
  return end === -1 ? null : messages.slice(0, end + 1);
}

/** Remembers whether the user has conversations, so the server renders the matching boot skeleton next time. */
function rememberHadThreads(value: boolean) {
  document.cookie = `${HAD_THREADS_COOKIE}=${value ? 1 : 0}; path=/; max-age=31536000; samesite=lax`;
}

const NO_THREADS: ThreadRow[] = [];

type Options = {
  defaultAgentId: string;
  defaultModelId: string;
  /** Models the backend serves now; a thread saved with a retired model falls back to the default. */
  models: string[];
  /** Agents kept only for old chats; a new chat started from one goes back to the default. */
  deprecatedAgents: string[];
  onError: (error: Error) => void;
  onRunFinalized: () => void;
};

/** One AG-UI runtime for the app: the current thread's agent, plus the user's thread list. */
export function useAgentRuntime({ defaultAgentId, defaultModelId, models, deprecatedAgents, onError, onRunFinalized }: Options) {
  const [threadId, setThreadId] = useState(() => crypto.randomUUID());
  const [agentId, setAgentId] = useState(defaultAgentId);
  const [modelId, setModelId] = useState(defaultModelId);
  const queryClient = useQueryClient();
  const threadsResult = useQuery(threadsQuery);
  // A failed list reads as empty, so the app still opens on a new chat.
  const threads: ThreadRow[] | null = threadsResult.data ?? (threadsResult.isError ? NO_THREADS : null);
  /** The conversation whose history is loading, so the thread shows a skeleton instead of the welcome. */
  const [opening, setOpening] = useState<string | null>(null);
  /** Until the first conversation is open (or there is none), the thread shows a skeleton, not the welcome. */
  const [boot, setBoot] = useState<"waiting" | "opening" | "done">("waiting");
  if (boot === "waiting" && threads !== null) setBoot(threads.length > 0 ? "opening" : "done");
  const runtimeRef = useRef<AgUiAssistantRuntime | null>(null);
  /** The backend answered a job while a run streamed here: reload the thread when the run ends. */
  const reloadPendingRef = useRef(false);
  /** Background jobs the backend is answering, by job id, with their thread. */
  const [answeringJobs, setAnsweringJobs] = useState<Record<string, string>>({});

  /** Conversations the user is having compacted now. */
  const [compactingThreads, setCompactingThreads] = useState<readonly string[]>([]);
  /** The run streaming here is compacting the conversation before it goes on. */
  const [autoCompacting, setAutoCompacting] = useState(false);

  const refreshContext = useCallback(
    (id: string) => void queryClient.invalidateQueries({ queryKey: contextKey(id) }),
    [queryClient],
  );
  const refreshThreads = useCallback(
    () => queryClient.invalidateQueries({ queryKey: threadsQuery.queryKey }),
    [queryClient],
  );
  /** The thread's messages as stored now, skipping the cache: after a run or a revert it is out of date. */
  const loadHistory = useCallback(
    (id: string) => queryClient.fetchQuery({ ...historyQuery(id), staleTime: 0 }),
    [queryClient],
  );

  // The model rides in the URL: the runtime only forwards model context in the body,
  // and the proxy sets forwardedProps itself.
  const agent = useMemo(
    () =>
      new LiveAgent({
        url: `/api/ag-ui/${encodeURIComponent(agentId)}?model=${encodeURIComponent(modelId)}`,
        threadId,
        fetch: proxyFetch,
      }),
    [agentId, modelId, threadId],
  );

  const finalizedRef = useRef(onRunFinalized);
  useEffect(() => {
    finalizedRef.current = onRunFinalized;
  });
  useEffect(() => {
    const { unsubscribe } = agent.subscribe({
      // The proxy has stored the thread by the time the stream starts.
      onRunStartedEvent: ({ input }) => {
        void refreshThreads();
        void queryClient.invalidateQueries({ queryKey: historyQuery(input.threadId).queryKey });
      },
      onCustomEvent: ({ event }) => {
        if (event.name === "compaction") setAutoCompacting((event.value as { status?: string } | null)?.status === "started");
      },
      onRunFinalized: ({ input }) => {
        setAutoCompacting(false);
        refreshContext(input.threadId);
        void refreshThreads();
        void queryClient.invalidateQueries({ queryKey: historyQuery(input.threadId).queryKey });
        finalizedRef.current();
        // Without a MESSAGES_SNAPSHOT (the backend sends none), the runtime streams
        // a resumed run into a new assistant message, away from the interrupted
        // sub-agent card. Reload the thread from /history to put the result back.
        const reload = reloadPendingRef.current;
        reloadPendingRef.current = false;
        if (input.resume?.length || reload) {
          void loadHistory(input.threadId)
            .then((messages) => runtimeRef.current?.thread.reset(messages))
            .catch(onError);
        }
      },
    });
    return unsubscribe;
  }, [agent, refreshThreads, refreshContext, loadHistory, queryClient, onError]);

  const threadList = useMemo<UseAgUiThreadListAdapter>(
    () => ({
      threadId,
      isLoading: threads === null,
      threads: (threads ?? []).map((t) => ({ status: "regular", id: t.id, title: t.title })),
      onSwitchToNewThread: () => {
        setOpening(null);
        setThreadId(crypto.randomUUID());
        setAgentId((current) => (deprecatedAgents.includes(splitMode(current).agentId) ? defaultAgentId : current));
      },
      onSwitchToThread: async (id) => {
        const row = threads?.find((t) => t.id === id);
        setOpening(id);
        setThreadId(id);
        if (row) {
          setAgentId(row.agentId);
          setModelId(row.modelId && models.includes(row.modelId) ? row.modelId : defaultModelId);
        }
        try {
          // Cached when the conversation was hovered, opened lately or is the newest.
          const [messages, run] = await Promise.all([queryClient.fetchQuery(historyQuery(id)), runStatus(id)]);
          const before = run.running ? beforeRun(messages, run.after) : null;
          if (!before) return { messages };
          // A reply is still running (the page reloaded or the stream dropped): join it,
          // then show the stored conversation once it ends.
          reloadPendingRef.current = true;
          return { messages: before, unstable_resume: true };
        } finally {
          // The runtime applies the messages after this resolves, so clear the flag a task
          // later or the welcome flashes in between. A later switch owns it by then; leave it.
          setTimeout(() => setOpening((current) => (current === id ? null : current)), 0);
        }
      },
      onRename: async (id, title) => {
        const res = await fetch(`/api/threads/${encodeURIComponent(id)}`, { method: "PATCH", body: JSON.stringify({ title }) });
        if (!res.ok) throw new Error(`Could not rename the conversation (HTTP ${res.status})`);
        await refreshThreads();
      },
      onDelete: async (id) => {
        const res = await fetch(`/api/threads/${encodeURIComponent(id)}`, { method: "DELETE" });
        if (!res.ok) throw new Error(`Could not delete the conversation (HTTP ${res.status})`);
        queryClient.setQueryData(threadsQuery.queryKey, (prev) => prev?.filter((t) => t.id !== id));
        queryClient.removeQueries({ queryKey: historyQuery(id).queryKey });
        if (id === threadId) await runtimeRef.current?.threads.switchToNewThread();
      },
    }),
    [threadId, threads, refreshThreads, models, defaultModelId, defaultAgentId, deprecatedAgents, queryClient],
  );

  const runtime = useAgUiRuntime({
    agent,
    showThinking: true,
    onError,
    adapters: { threadList },
  });
  useEffect(() => {
    runtimeRef.current = runtime;
  });

  // Open the most recent conversation once the list first arrives.
  const openedRef = useRef(false);
  useEffect(() => {
    if (threads === null || openedRef.current) return;
    openedRef.current = true;
    rememberHadThreads(threads.length > 0);
    if (!threads[0]) return;
    void runtime.threads
      .switchToThread(threads[0].id)
      .catch(onError)
      .finally(() => setBoot("done"));
  }, [threads, runtime, onError]);

  const threadIdRef = useRef(threadId);
  useEffect(() => {
    threadIdRef.current = threadId;
  });

  /**
   * Drops the message and everything after it, then reloads the thread.
   * Resolves the message's text, whether this thread is still open, and
   * whether the transcript was reloaded. A failed reload never repeats the revert.
   */
  const revert = useCallback(
    async (messageId: string) => {
      const origin = threadId;
      const text = await revertThread(origin, messageId);
      const open = () => threadIdRef.current === origin;
      let synced = false;
      try {
        const messages = await loadHistory(origin);
        if (open()) {
          runtimeRef.current?.thread.reset(messages);
          synced = true;
        }
      } catch {
        toast.error("Reverted, but the conversation didn't reload. Reopen it to see the change.");
      }
      refreshContext(origin);
      void refreshThreads();
      return { text, open: open(), synced };
    },
    [threadId, refreshThreads, refreshContext, loadHistory],
  );

  /** Reverts to before the message and puts its text back in the composer. */
  const undo = useCallback(
    async (messageId: string) => {
      const { text, open } = await revert(messageId);
      // Another conversation was opened meanwhile; leave its composer alone.
      if (!open) return;
      runtimeRef.current?.thread.composer.setText(text);
      // Focus once the composer has the text, with the caret at the end.
      setTimeout(() => {
        const box = document.querySelector<HTMLTextAreaElement>('textarea[aria-label="Message input"]');
        box?.focus();
        box?.setSelectionRange(box.value.length, box.value.length);
      }, 0);
    },
    [revert],
  );

  /** Reverts to before the message and sends it again, for a fresh answer. */
  const regenerate = useCallback(
    async (messageId: string) => {
      const { text, open, synced } = await revert(messageId);
      if (open && synced) runtimeRef.current?.thread.append({ role: "user", content: [{ type: "text", text }] });
    },
    [revert],
  );

  /** Marks a job the backend is answering on its thread (or no longer, with null). */
  const setAnswering = useCallback((jobId: string, jobThreadId: string | null) => {
    setAnsweringJobs((current) => {
      if ((current[jobId] ?? null) === jobThreadId) return current;
      const next = { ...current };
      if (jobThreadId) next[jobId] = jobThreadId;
      else delete next[jobId];
      return next;
    });
  }, []);
  /** The backend is answering a job in the open conversation, so it takes no messages. */
  const answering = Object.values(answeringJobs).includes(threadId);

  /** Shows the reply the backend wrote to an ended job: reloads the thread now, or after the run streaming here. */
  const reloadThread = useCallback(
    (jobThreadId: string) => {
      void queryClient.invalidateQueries({ queryKey: historyQuery(jobThreadId).queryKey });
      refreshContext(jobThreadId);
      void refreshThreads();
      const thread = runtimeRef.current?.thread;
      if (!thread || threadIdRef.current !== jobThreadId) return;
      const state = thread.getState();
      if (state.isRunning || state.isLoading) {
        reloadPendingRef.current = true;
        return;
      }
      void loadHistory(jobThreadId)
        .then((messages) => {
          if (threadIdRef.current === jobThreadId) runtimeRef.current?.thread.reset(messages);
        })
        .catch(onError);
    },
    [queryClient, refreshThreads, refreshContext, loadHistory, onError],
  );
  // A reply whose stream couldn't be followed again: show it as stored, once it is done.
  useEffect(() => {
    agent.whenLost(reloadThread);
  }, [agent, reloadThread]);

  /** Compacts the open conversation now; sending in it waits until that's done. */
  const compact = useCallback(
    async (instructions: string) => {
      setCompactingThreads((current) => [...current, threadId]);
      try {
        await compactThread(threadId, modelId, instructions);
        await queryClient.invalidateQueries({ queryKey: contextKey(threadId) });
      } finally {
        setCompactingThreads((current) => current.filter((id) => id !== threadId));
        finalizedRef.current();
      }
    },
    [threadId, modelId, queryClient],
  );
  const compacting = compactingThreads.includes(threadId);

  const booting = boot !== "done";
  const loadingThread = booting || opening !== null;
  return {
    runtime,
    threadId,
    compact,
    compacting,
    autoCompacting,
    agentId,
    setAgentId,
    modelId,
    setModelId,
    threads,
    loadingThread,
    booting,
    undo,
    regenerate,
    answering,
    setAnswering,
    reloadThread,
  };
}
