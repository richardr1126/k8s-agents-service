import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { fromBackend } from "@/lib/internal-auth";
import { serversWithTokens } from "@/lib/mcp-servers";

/**
 * A user's MCP servers with fresh access tokens, for the backend, which turns each
 * into a skill and calls its tools as the user.
 */

const bodySchema = z.object({ user_id: z.string().min(1).max(200) });

export async function POST(req: NextRequest) {
  if (!fromBackend(req)) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  const parsed = bodySchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: "Invalid body" }, { status: 400 });
  try {
    const servers = await serversWithTokens(parsed.data.user_id);
    return NextResponse.json({ servers }, { headers: { "Cache-Control": "no-store" } });
  } catch (e) {
    console.error("Listing MCP servers failed:", e instanceof Error ? e.message : e);
    return NextResponse.json({ error: "Listing servers failed" }, { status: 500 });
  }
}
