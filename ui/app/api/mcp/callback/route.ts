import { NextRequest, NextResponse } from "next/server";
import { baseUrl } from "@/lib/base-url";
import { CALLBACK_PATH, finishConnect, McpError, STATE_COOKIE } from "@/lib/mcp-servers";
import { getSession } from "@/lib/server";

/** An MCP server's redirect back after the user approves or declines. */
export async function GET(req: NextRequest) {
  const session = await getSession();
  if (!session) return NextResponse.redirect(`${baseUrl()}/signin`);
  let result = "connected";
  try {
    await finishConnect(session.user.id, req.nextUrl.searchParams, req.cookies.get(STATE_COOKIE)?.value);
  } catch (e) {
    if (!(e instanceof McpError)) console.error("MCP connect failed:", e instanceof Error ? e.message : e);
    result = e instanceof McpError ? e.message : "Connecting the server failed.";
  }
  const res = NextResponse.redirect(`${baseUrl()}/settings?mcp=${encodeURIComponent(result)}#mcp`);
  res.cookies.set(STATE_COOKIE, "", { path: CALLBACK_PATH, maxAge: 0 });
  return res;
}
