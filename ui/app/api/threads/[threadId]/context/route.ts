import { NextRequest, NextResponse } from "next/server";
import { ownedThread } from "@/lib/owned-thread";
import { backendFetch } from "@/lib/server";

/** How full the conversation's context is for `?model=`, where it was compacted, and its running jobs. */
export async function GET(req: NextRequest, context: { params: Promise<{ threadId: string }> }) {
  const owned = await ownedThread(context);
  if ("status" in owned) return NextResponse.json({ error: "Thread not found" }, { status: owned.status });
  const upstream = await backendFetch("/thread/context", {
    method: "POST",
    body: JSON.stringify({
      thread_id: owned.threadId,
      user_id: owned.user.id,
      agent_id: owned.agent,
      model: req.nextUrl.searchParams.get("model"),
    }),
    cache: "no-store",
  });
  if (!upstream.ok) return NextResponse.json({ error: "Couldn't read the conversation's context" }, { status: 502 });
  return NextResponse.json(await upstream.json(), { headers: { "Cache-Control": "no-store" } });
}
