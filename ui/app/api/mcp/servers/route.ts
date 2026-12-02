import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { addServer, listServers, McpError } from "@/lib/mcp-servers";
import { backendFetch, getSession } from "@/lib/server";

/** The user's MCP servers, and adding one. */

async function user() {
  const session = await getSession();
  if (!session) return { error: NextResponse.json({ error: "Unauthorized" }, { status: 401 }) };
  if (session.user.isAnonymous) return { error: NextResponse.json({ error: "Create an account to connect MCP servers." }, { status: 403 }) };
  return { userId: session.user.id };
}

export async function GET() {
  const { userId, error } = await user();
  if (error) return error;
  return NextResponse.json({ servers: await listServers(userId) });
}

const bodySchema = z.object({
  url: z.string().trim().min(1).max(500),
  name: z.string().trim().max(30).optional(),
  label: z.string().trim().max(60).optional(),
});

/** The built-in skills' names, which a server can't take. */
async function reserved(): Promise<string[]> {
  const res = await backendFetch("/skills");
  if (!res.ok) throw new Error(`Backend request failed: ${res.status}`);
  return ((await res.json()) as { name: string }[]).map((s) => s.name);
}

export async function POST(req: NextRequest) {
  const { userId, error } = await user();
  if (error) return error;
  const parsed = bodySchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: parsed.error.issues[0]?.message ?? "Invalid body" }, { status: 400 });
  try {
    const server = await addServer(userId, parsed.data, await reserved());
    return NextResponse.json({ server }, { status: 201 });
  } catch (e) {
    if (e instanceof McpError) return NextResponse.json({ error: e.message }, { status: e.status });
    console.error("Adding an MCP server failed:", e instanceof Error ? e.message : e);
    return NextResponse.json({ error: "Adding the server failed." }, { status: 500 });
  }
}
