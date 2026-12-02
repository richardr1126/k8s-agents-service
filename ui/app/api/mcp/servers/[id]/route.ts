import { NextResponse } from "next/server";
import { removeServer } from "@/lib/mcp-servers";
import { getSession } from "@/lib/server";

/** Removes one of the user's MCP servers. */
export async function DELETE(_req: Request, { params }: { params: Promise<{ id: string }> }) {
  const session = await getSession();
  if (!session) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  await removeServer(session.user.id, (await params).id);
  return NextResponse.json({ ok: true });
}
