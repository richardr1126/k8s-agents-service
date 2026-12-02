import { NextResponse } from "next/server";
import { baseUrl } from "@/lib/base-url";
import { beginConnect, CALLBACK_PATH, McpError, STATE_COOKIE } from "@/lib/mcp-servers";
import { getSession } from "@/lib/server";

/** Sends the user to an MCP server's sign-in to approve this app. */

const back = (result: string) => `${baseUrl()}/settings?mcp=${encodeURIComponent(result)}#mcp`;

export async function GET(_req: Request, { params }: { params: Promise<{ id: string }> }) {
  const session = await getSession();
  if (!session) return NextResponse.redirect(`${baseUrl()}/signin`);
  if (session.user.isAnonymous) return NextResponse.redirect(back("Create an account to connect MCP servers."));
  try {
    const { url, cookie } = await beginConnect(session.user.id, (await params).id);
    const res = NextResponse.redirect(url);
    res.cookies.set(STATE_COOKIE, cookie, {
      httpOnly: true,
      secure: baseUrl().startsWith("https:"),
      sameSite: "lax",
      path: CALLBACK_PATH,
      maxAge: 600,
    });
    return res;
  } catch (e) {
    if (e instanceof McpError) return NextResponse.redirect(back(e.message));
    throw e;
  }
}
