import { describe, expect, test, vi } from "vitest";

vi.stubEnv("BASE_URL", "https://chat.example.com");
vi.mock("@/db", () => ({ db: {} }));
vi.mock("@/lib/settings/store", () => ({ getSettings: async () => ({ values: { openreaderUrl: null } }) }));

vi.mock("node:dns/promises", () => ({
  lookup: async (host: string) => [{ address: host === "private.example.com" ? "10.1.2.3" : "93.184.216.34", family: 4 }],
}));

const { checkName, checkTarget, coversResource, discover, nameFrom, serverUrl, wellKnown } = await import("@/lib/mcp-servers");

const PROD = { NODE_ENV: "production" };

describe("server URLs", () => {
  test("production takes public HTTPS only", () => {
    expect(serverUrl("https://openreader.example.com/api/mcp#x", PROD).toString()).toBe("https://openreader.example.com/api/mcp");
    for (const bad of [
      "http://openreader.example.com/api/mcp",
      "https://localhost/mcp",
      "https://10.0.0.4/mcp",
      "https://192.168.1.2/mcp",
      "https://169.254.169.254/latest",
      "https://[::1]/mcp",
      "https://[fd00::1]/mcp",
      "https://api.default.svc/mcp",
      "https://intranet/mcp",
    ]) {
      expect(() => serverUrl(bad, PROD), bad).toThrow();
    }
    expect(() => serverUrl("https://me:pw@example.com/mcp", PROD)).toThrow(/sign-in/);
    expect(() => serverUrl("not a url", PROD)).toThrow(/isn't a URL/);
  });

  test("a public IPv6 address is fine, a private one isn't", () => {
    expect(serverUrl("https://[2606:4700::1111]/mcp", PROD).hostname).toBe("[2606:4700::1111]");
    expect(() => serverUrl("https://[::ffff:10.0.0.1]/mcp", PROD)).toThrow();
  });

  test("every request is checked where the name resolves to", async () => {
    await expect(checkTarget("https://reader.example.com/api/auth/token", PROD)).resolves.toBeUndefined();
    await expect(checkTarget("https://private.example.com/mcp", PROD)).rejects.toThrow(/can't reach/);
    await expect(checkTarget("http://127.0.0.1:8080/.well-known/x", PROD)).rejects.toThrow(/can't reach/);
    await expect(checkTarget("http://127.0.0.1:8080/x", { NODE_ENV: "development" })).resolves.toBeUndefined();
  });

  test("development takes local servers", () => {
    expect(serverUrl("http://localhost:3103/api/mcp", { NODE_ENV: "development" }).host).toBe("localhost:3103");
    expect(() => serverUrl("ftp://localhost/x", { NODE_ENV: "development" })).toThrow();
  });
});

describe("names", () => {
  test("come from the server's own name, then its host or path", () => {
    expect(nameFrom(new URL("http://localhost:3103/api/mcp"), "OpenReader MCP")).toBe("openreader");
    expect(nameFrom(new URL("https://mcp.linear.app/mcp"))).toBe("linear");
    expect(nameFrom(new URL("https://www.example.com/mcp"))).toBe("example");
    expect(nameFrom(new URL("http://localhost:8000/notes/mcp"))).toBe("notes");
    expect(nameFrom(new URL("http://localhost:8000/mcp"))).toBe("mcp");
    expect(nameFrom(new URL("https://example.com/mcp"), "42")).toBe("example");
  });

  test("must be free and well formed", () => {
    expect(checkName(" Notes ", ["web"])).toBe("notes");
    expect(() => checkName("web", ["web"])).toThrow(/taken/);
    expect(() => checkName("a b", [])).toThrow(/lowercase/);
  });
});

describe("discovery", () => {
  test("metadata must be for the server itself or a parent of it", () => {
    const at = new URL("https://reader.example.com/api/mcp");
    for (const ok of ["https://reader.example.com/api/mcp", "https://reader.example.com/api/mcp/", "https://reader.example.com", "https://reader.example.com/api"])
      expect(coversResource(ok, at), ok).toBe(true);
    for (const bad of ["https://bank.example.com/api/mcp", "https://reader.example.com/api/mc", "https://reader.example.com/other", "http://reader.example.com/api/mcp", "reader"])
      expect(coversResource(bad, at), bad).toBe(false);
  });

  test("metadata for another service is refused", async () => {
    const fetcher = (async (input: string | URL | Request) =>
      String(input) === MCP
        ? new Response("", { status: 401, headers: { "www-authenticate": `Bearer resource_metadata="${PRM}"` } })
        : Response.json({ resource: "https://bank.example.com", authorization_servers: ["https://bank.example.com"] })) as typeof fetch;
    await expect(discover(new URL(MCP), fetcher)).rejects.toThrow(/different address/);
  });

  const MCP = "https://reader.example.com/api/mcp";
  const PRM = "https://reader.example.com/.well-known/oauth-protected-resource/api/mcp";
  const AS = "https://reader.example.com/.well-known/oauth-authorization-server/api/auth";

  test("well-known documents are looked up path-aware first", () => {
    expect(wellKnown(new URL(MCP), "oauth-protected-resource")).toEqual([PRM, "https://reader.example.com/.well-known/oauth-protected-resource"]);
  });

  test("follows the 401 to the protected resource and its authorization server", async () => {
    const fetcher = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url === MCP) return new Response("", { status: 401, headers: { "www-authenticate": `Bearer resource_metadata="${PRM}"` } });
      if (url === PRM)
        return Response.json({
          resource: MCP,
          authorization_servers: ["https://reader.example.com/api/auth"],
          scopes_supported: ["documents:read", "offline_access"],
          resource_name: "OpenReader MCP",
        });
      if (url === AS)
        return Response.json({
          issuer: "https://reader.example.com/api/auth",
          authorization_endpoint: "https://reader.example.com/api/auth/oauth2/authorize",
          token_endpoint: "https://reader.example.com/api/auth/oauth2/token",
          registration_endpoint: "https://reader.example.com/api/auth/oauth2/register",
          client_id_metadata_document_supported: true,
        });
      return new Response("", { status: 404 });
    });
    const found = await discover(new URL(MCP), fetcher as typeof fetch);
    expect(found).toEqual({
      auth: "oauth",
      server: expect.objectContaining({
        resource: MCP,
        issuer: "https://reader.example.com/api/auth",
        tokenEndpoint: "https://reader.example.com/api/auth/oauth2/token",
        metadataClients: true,
        scopes: ["documents:read", "offline_access"],
        resourceName: "OpenReader MCP",
      }),
    });
  });

  test("authorization server metadata must name the issuer it was looked up for", async () => {
    const fetcher = (async (input: string | URL | Request) => {
      const url = String(input);
      if (url === MCP) return new Response("", { status: 401, headers: { "www-authenticate": `Bearer resource_metadata="${PRM}"` } });
      if (url === PRM) return Response.json({ resource: MCP, authorization_servers: ["https://reader.example.com/api/auth"] });
      if (url === AS)
        return Response.json({ issuer: "https://evil.example", authorization_endpoint: "https://evil.example/a", token_endpoint: "https://evil.example/t" });
      return new Response("", { status: 404 });
    }) as typeof fetch;
    await expect(discover(new URL(MCP), fetcher)).rejects.toThrow(/can't be found/);
  });

  test("a server that answers needs no sign-in, and missing metadata is an error", async () => {
    expect(await discover(new URL(MCP), (async () => Response.json({ jsonrpc: "2.0", id: 1, result: {} })) as typeof fetch)).toEqual({ auth: "none" });
    await expect(discover(new URL(MCP), (async () => new Response("<html>", { headers: { "content-type": "text/html" } })) as typeof fetch)).rejects.toThrow(/isn't an MCP endpoint/);
    const elsewhere = (async (input: string | URL | Request) =>
      String(input) === MCP
        ? new Response("", { status: 401, headers: { "www-authenticate": 'Bearer resource_metadata="https://evil.example/prm"' } })
        : new Response("", { status: 404 })) as typeof fetch;
    await expect(discover(new URL(MCP), elsewhere)).rejects.toThrow(/doesn't describe/);
  });
});
