import type { AgUiMessage } from "@assistant-ui/react-ag-ui";

export type ServiceInfo = {
  agents: { key: string; description: string; deprecated?: boolean }[];
  models: string[];
  default_agent: string;
  default_model: string;
  focuses?: { name: string; label: string; description: string }[];
  skills?: { name: string; description: string; workflows: string[] }[];
};

export type ThreadRow = { id: string; title: string; agentId: string; modelId: string | null; updatedAt: string };

/** A point where the conversation so far was replaced, for the model, by a summary. */
export type Compaction = {
  id: string;
  summary: string;
  trigger: "auto" | "manual";
  tokensBefore: number;
  createdAt: number;
  /** The user message whose turn it was made in. */
  turnId: string | null;
  /** It was made once that turn's reply had ended, rather than before or during it. */
  afterTurn: boolean;
};

export type RunningJob = { id: string; workflow: string; progress: string; agent: string | null };

export type ThreadContext = {
  /** Whether this chat's agent can compact. */
  supported: boolean;
  usedTokens: number;
  /** Where the conversation is compacted by itself. */
  triggerTokens: number;
  windowTokens: number;
  compactions: Compaction[];
  jobs: RunningJob[];
};

/** One sub-agent run in a thread, as returned by the backend's POST /history. */
export type SubagentRun = {
  subagentRunId: string;
  parentToolCallId: string;
  name: string;
  description: string;
  status: "success" | "error";
  error?: string;
};

export type History = {
  messages: (AgUiMessage & { subagentRunId?: string })[];
  subagents: SubagentRun[];
};
