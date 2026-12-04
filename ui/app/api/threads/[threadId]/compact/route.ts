import { NextResponse } from "next/server";
import { ownedThread } from "@/lib/owned-thread";
import { admitRun } from "@/lib/run-limits";
import { backendFetch } from "@/lib/server";
import { getSettings } from "@/lib/settings/store";

// Summarizing a long conversation can take a while.
export const maxDuration = 300;

/** Compacts the conversation now. It calls the model, so it counts as a run. */
export async function POST(req: Request, context: { params: Promise<{ threadId: string }> }) {
  const owned = await ownedThread(context);
  if ("status" in owned) return NextResponse.json({ error: "Thread not found" }, { status: owned.status });
  const body = (await req.json().catch(() => null)) as { instructions?: unknown; model?: unknown } | null;
  const model = typeof body?.model === "string" ? body.model : null;
  const instructions = typeof body?.instructions === "string" ? body.instructions.slice(0, 1000) : "";
  const { enabledModels } = (await getSettings()).values;
  if (enabledModels.length && (!model || !enabledModels.includes(model))) {
    return NextResponse.json({ error: "That model is not offered" }, { status: 400 });
  }
  const denial = await admitRun(owned.user);
  if (denial) return NextResponse.json({ error: denial.message }, { status: 429 });

  const upstream = await backendFetch("/thread/compact", {
    method: "POST",
    body: JSON.stringify({
      thread_id: owned.threadId,
      user_id: owned.user.id,
      agent_id: owned.agent,
      model,
      instructions,
    }),
  });
  const result = (await upstream.json().catch(() => null)) as { detail?: unknown } | null;
  if (!upstream.ok) {
    const error = typeof result?.detail === "string" ? result.detail : "Couldn't compact the conversation.";
    return NextResponse.json({ error }, { status: [409, 422].includes(upstream.status) ? upstream.status : 502 });
  }
  return NextResponse.json(result);
}
