import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import { and, eq } from "drizzle-orm";
import { db } from "@/db";
import { mcpServers, user } from "@/db/schema";
import { baseUrl } from "@/lib/base-url";
import { seal, unseal } from "@/lib/crypto";
import { clientMetadata, METADATA_SCOPES, metadataClientId } from "@/lib/openreader";

/**
 * MCP servers a user connects in settings, each a skill in their chats.
 *
 * Adding a server finds out how it signs in, as the MCP authorization spec lays
 * out: an unauthenticated request answers 401 with the protected resource's
 * metadata, which names its authorization server. This app is a public OAuth
 * client there, identified by its client ID metadata document (CIMD) when the
 * server accepts one and this app is on public HTTPS, else registered on the spot.
 * The user approves with PKCE, and the tokens are kept sealed and refreshed here;
 * the backend asks for a fresh access token whenever it calls a tool.
 */

export const CALLBACK_PATH = "/api/mcp/callback";
export const STATE_COOKIE = "mcp_oauth";
export const MAX_SERVERS = 10;

const TOKEN_PURPOSE = "mcp-token";
const STATE_PURPOSE = "mcp-state";
const STATE_TTL_MS = 10 * 60_000;
const EXPIRY_MARGIN_MS = 60_000;
const NAME = /^[a-z][a-z0-9-]{1,29}$/;

export class McpError extends Error {
  constructor(
    message: string,
    readonly status = 400,
    readonly code?: string,
  ) {
    super(message);
  }
}

const b64url = (data: Buffer) => data.toString("base64url");
const str = (v: unknown) => (typeof v === "string" && v ? v : undefined);

export function redirectUri(env: Record<string, string | undefined> = process.env): string {
  return `${new URL(baseUrl(env)).origin}${CALLBACK_PATH}`;
}

function isLocal(hostname: string): boolean {
  const host = hostname.replace(/^\[|\]$/g, "");
  return ["localhost", "127.0.0.1", "::1"].includes(host) || host.endsWith(".localhost");
}

/** Private, loopback and cluster-internal addresses, which a user's server may not point at in production. */
function isInternal(hostname: string): boolean {
  const host = hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (isIP(host) === 6) return host === "::" || host === "::1" || /^(fc|fd|fe8|fe9|fea|feb)/.test(host) || host.startsWith("::ffff:");
  if (isLocal(host) || /\.(local|internal|svc|cluster\.local)$/.test(host) || (!isIP(host) && !host.includes("."))) return true;
  if (isIP(host) === 4) {
    const [a, b] = host.split(".").map(Number);
    return a === 10 || a === 127 || a === 0 || (a === 169 && b === 254) || (a === 172 && b! >= 16 && b! <= 31) || (a === 192 && b === 168) || (a === 100 && b! >= 64 && b! <= 127);
  }
  return false;
}

/** The server URL as given, if this app may reach it: HTTPS on a public host, or anything while developing. */
export function serverUrl(raw: string, env: Record<string, string | undefined> = process.env): URL {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    throw new McpError("That isn't a URL.");
  }
  if (url.username || url.password) throw new McpError("Leave sign-in details out of the URL.");
  url.hash = "";
  const developing = env.NODE_ENV !== "production";
  if (developing) {
    if (url.protocol !== "https:" && url.protocol !== "http:") throw new McpError("Use an http(s) URL.");
    return url;
  }
  if (url.protocol !== "https:") throw new McpError("MCP servers must use HTTPS.");
  if (isInternal(url.hostname)) throw new McpError("That address isn't reachable from here.");
  return url;
}

/**
 * A skill name for a server: the first word of the name it gives itself ("OpenReader MCP"
 * -> `openreader`), else from its URL (`https://openreader.example.com/api/mcp` -> `openreader`).
 */
export function nameFrom(url: URL, resourceName?: string): string {
  const given = resourceName?.toLowerCase().match(/[a-z][a-z0-9-]*/)?.[0]?.replace(/-+$/, "");
  if (given && NAME.test(given)) return given;
  const labels = url.hostname.split(".").filter((l) => !["www", "mcp", "api"].includes(l));
  const word = (isLocal(url.hostname) || isIP(url.hostname) ? url.pathname.split("/").find((p) => p && p !== "api" && p !== "mcp") : labels[0]) ?? "mcp";
  const name = word.toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^[^a-z]+|-+$/g, "");
  return NAME.test(name) ? name : "mcp";
}

export function checkName(name: string, taken: Iterable<string>): string {
  const clean = name.trim().toLowerCase();
  if (!NAME.test(clean)) throw new McpError("A name is 2 to 30 lowercase letters, digits or dashes, starting with a letter.");
  if (new Set(taken).has(clean)) throw new McpError(`"${clean}" is taken; pick another name.`);
  return clean;
}

// --- Discovery ---

type Fetch = typeof fetch;

/**
 * In production, every request to a server or its sign-in service goes to public HTTPS:
 * the host and the addresses it resolves to must not be internal. A name that resolves
 * differently between this check and the request (DNS rebinding) isn't caught here.
 */
export async function checkTarget(raw: string, env: Record<string, string | undefined> = process.env): Promise<void> {
  if (env.NODE_ENV !== "production") return;
  const url = new URL(raw);
  if (url.protocol !== "https:" || isInternal(url.hostname)) throw new McpError("That server points somewhere this app can't reach.", 502);
  const host = url.hostname.replace(/^\[|\]$/g, "");
  if (isIP(host)) return;
  let addresses: { address: string }[];
  try {
    addresses = await lookup(host, { all: true });
  } catch {
    throw new McpError("That server can't be reached.", 502);
  }
  if (addresses.some((a) => isInternal(a.address))) throw new McpError("That server points somewhere this app can't reach.", 502);
}

/** `fetcher`, checking each destination first and never following redirects. */
function guarded(fetcher: Fetch): Fetch {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    await checkTarget(input instanceof Request ? input.url : String(input));
    return fetcher(input, { ...init, redirect: "error" });
  }) as Fetch;
}

async function getJson(url: string, fetcher: Fetch): Promise<Record<string, unknown> | null> {
  try {
    const res = await fetcher(url, { headers: { accept: "application/json" }, cache: "no-store", redirect: "error", signal: AbortSignal.timeout(10_000) });
    if (!res.ok) return null;
    const body = (await res.json()) as unknown;
    return body && typeof body === "object" ? (body as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

export type AuthServer = {
  resource: string;
  issuer: string;
  authorizationEndpoint: string;
  tokenEndpoint: string;
  registrationEndpoint?: string;
  revocationEndpoint?: string;
  /** Whether it names itself (`iss`) in every authorization response (RFC 9207). */
  namesIssuer: boolean;
  metadataClients: boolean;
  scopes: string[];
  resourceName?: string;
};

export type Discovery = { auth: "none"; name?: string } | { auth: "oauth"; server: AuthServer };

/** The candidate URLs for a document under `/.well-known/<kind>`, path-aware first. */
export function wellKnown(url: URL, kind: string): string[] {
  const path = url.pathname.replace(/\/+$/, "");
  const urls = [`${url.origin}/.well-known/${kind}${path}`, `${url.origin}/.well-known/${kind}`];
  return [...new Set(urls)];
}

async function authServerMetadata(issuer: string, fetcher: Fetch): Promise<Record<string, unknown> | null> {
  const url = new URL(issuer);
  const path = url.pathname.replace(/\/+$/, "");
  const candidates = [
    ...wellKnown(url, "oauth-authorization-server"),
    ...wellKnown(url, "openid-configuration"),
    ...(path ? [`${url.origin}${path}/.well-known/openid-configuration`] : []),
  ];
  for (const candidate of candidates) {
    const body = await getJson(candidate, fetcher);
    // RFC 8414: the document must name the issuer it was looked up for.
    if (body && body.issuer === issuer && str(body.authorization_endpoint) && str(body.token_endpoint)) return body;
  }
  return null;
}

/**
 * Whether metadata for `resource` speaks for the server at `url` (RFC 9728 section 3.3):
 * the same URL, or a parent of it on the same origin, as MCP servers often name.
 * Otherwise a server could have this app ask for a token meant for another service.
 */
export function coversResource(resource: string, url: URL): boolean {
  let named: URL;
  try {
    named = new URL(resource);
  } catch {
    return false;
  }
  if (named.origin !== url.origin || named.hash || (named.search && named.search !== url.search)) return false;
  const path = named.pathname.replace(/\/+$/, "");
  return url.pathname.replace(/\/+$/, "") === path || url.pathname.startsWith(`${path}/`);
}

/** Whether a successful answer to `initialize` is one, rather than some web page. */
async function speaksMcp(res: Response): Promise<boolean> {
  const type = res.headers.get("content-type") ?? "";
  if (type.includes("text/event-stream")) {
    await res.body?.cancel();
    return true;
  }
  const body = (await res.json().catch(() => null)) as { jsonrpc?: unknown; result?: unknown } | null;
  return body?.jsonrpc === "2.0" && Boolean(body.result);
}

/** How a server signs in: nothing, or OAuth with the authorization server its metadata names. */
export async function discover(url: URL, fetcher: Fetch = fetch): Promise<Discovery> {
  fetcher = guarded(fetcher);
  let res: Response;
  try {
    res = await fetcher(url, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: new URL(baseUrl()).host, version: "1" } },
      }),
      cache: "no-store",
      redirect: "error",
      signal: AbortSignal.timeout(10_000),
    });
  } catch {
    throw new McpError("That server can't be reached.", 502);
  }
  if (res.ok) {
    if (!(await speaksMcp(res))) throw new McpError("That URL isn't an MCP endpoint.", 502);
    return { auth: "none" };
  }
  if (res.status !== 401 && res.status !== 403) throw new McpError(`That server answered ${res.status}; check the URL is its MCP endpoint.`, 502);

  const challenge = res.headers.get("www-authenticate") ?? "";
  const named = /resource_metadata="([^"]+)"/i.exec(challenge)?.[1];
  let prm: Record<string, unknown> | null = null;
  for (const candidate of [...(named ? [named] : []), ...wellKnown(url, "oauth-protected-resource")]) {
    if (!URL.canParse(candidate, url.toString())) continue;
    const at = new URL(candidate, url);
    const body = await getJson(at.toString(), fetcher);
    // Metadata kept on another origin must say which resource it is for.
    if (!body || (at.origin !== url.origin && !str(body.resource))) continue;
    prm = body;
    break;
  }
  const issuer = Array.isArray(prm?.authorization_servers) ? str(prm.authorization_servers[0]) : undefined;
  if (!prm || !issuer) throw new McpError("That server needs a sign-in it doesn't describe, so it can't be connected.", 502);
  const resource = str(prm.resource);
  if (resource && !coversResource(resource, url)) throw new McpError("That server's sign-in is for a different address, so it can't be connected.", 502);
  const meta = await authServerMetadata(issuer, fetcher);
  if (!meta) throw new McpError("That server's sign-in service can't be found.", 502);
  const supported = Array.isArray(prm.scopes_supported) ? prm.scopes_supported.filter((s): s is string => typeof s === "string") : [];
  return {
    auth: "oauth",
    server: {
      resource: resource ?? url.toString(),
      issuer,
      authorizationEndpoint: str(meta.authorization_endpoint)!,
      tokenEndpoint: str(meta.token_endpoint)!,
      registrationEndpoint: str(meta.registration_endpoint),
      revocationEndpoint: str(meta.revocation_endpoint),
      namesIssuer: meta.authorization_response_iss_parameter_supported === true,
      metadataClients: meta.client_id_metadata_document_supported === true,
      scopes: supported,
      resourceName: str(prm.resource_name),
    },
  };
}

// --- Connecting ---

async function clientIdFor(server: AuthServer, fetcher: Fetch): Promise<string> {
  const metadataId = metadataClientId();
  // The metadata document lists the scopes it may ask for; other servers register instead.
  const allowed = new Set(METADATA_SCOPES.split(" "));
  if (metadataId && server.metadataClients && server.scopes.every((s) => allowed.has(s))) return metadataId;
  if (!server.registrationEndpoint) throw new McpError("That server doesn't accept new apps.", 503);
  const { client_name, client_uri, grant_types, response_types, token_endpoint_auth_method } = clientMetadata();
  const loopback = isLocal(new URL(redirectUri()).hostname);
  const res = await fetcher(server.registrationEndpoint, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify({
      client_name,
      client_uri,
      redirect_uris: [redirectUri()],
      grant_types,
      response_types,
      token_endpoint_auth_method,
      ...(server.scopes.length ? { scope: server.scopes.join(" ") } : {}),
      application_type: loopback ? "native" : "web",
    }),
    signal: AbortSignal.timeout(10_000),
  });
  const body = (await res.json().catch(() => ({}))) as { client_id?: string; error_description?: string };
  if (!res.ok || !body.client_id) throw new McpError(body.error_description || `That server refused to register this app (${res.status}).`, 502);
  return body.client_id;
}

/** What a connection attempt will save once it succeeds, kept sealed in a cookie until then. */
type Pending = { namesIssuer: boolean; state: string; verifier: string; serverId: string; clientId: string; issuer: string; resource: string; userId: string; exp: number };

/** Where to send the user to approve a server, and the sealed state the callback checks. */
export async function beginConnect(userId: string, serverId: string, fetcher: Fetch = fetch): Promise<{ url: string; cookie: string }> {
  fetcher = guarded(fetcher);
  const row = await getRow(userId, serverId);
  if (row.auth !== "oauth") throw new McpError("That server doesn't need signing in to.");
  const found = await discover(new URL(row.url), fetcher);
  if (found.auth !== "oauth") throw new McpError("That server doesn't need signing in to any more.");
  const server = found.server;
  const clientId = row.clientId && row.issuer === server.issuer ? row.clientId : await clientIdFor(server, fetcher);
  const scope = server.scopes.join(" ");
  await checkTarget(server.authorizationEndpoint);
  const state = b64url(randomBytes(24));
  const verifier = b64url(randomBytes(32));
  const url = new URL(server.authorizationEndpoint);
  const query = {
    response_type: "code",
    client_id: clientId,
    redirect_uri: redirectUri(),
    ...(scope ? { scope } : {}),
    resource: server.resource,
    state,
    code_challenge: b64url(createHash("sha256").update(verifier).digest()),
    code_challenge_method: "S256",
  };
  for (const [key, value] of Object.entries(query)) url.searchParams.set(key, value);
  const pending: Pending = { namesIssuer: server.namesIssuer, state, verifier, serverId: row.id, clientId, issuer: server.issuer, resource: server.resource, userId, exp: Date.now() + STATE_TTL_MS };
  return { url: url.toString(), cookie: seal(JSON.stringify(pending), STATE_PURPOSE) };
}

type Tokens = { access_token: string; refresh_token?: string; expires_in?: number; scope?: string };

async function tokenRequest(endpoint: string, form: Record<string, string>, fetcher: Fetch): Promise<Tokens> {
  let res: Response;
  try {
    res = await fetcher(endpoint, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
      body: new URLSearchParams(form),
      signal: AbortSignal.timeout(15_000),
    });
  } catch {
    throw new McpError("The server's sign-in service can't be reached right now.", 503);
  }
  const body = (await res.json().catch(() => ({}))) as Partial<Tokens> & { error?: string; error_description?: string };
  if (!res.ok || !body.access_token) throw new McpError(body.error_description || `The token request failed (${res.status}).`, 502, body.error);
  return body as Tokens;
}

const expiresAt = (tokens: Tokens) => new Date(Date.now() + (tokens.expires_in ?? 3600) * 1000);

/** Finishes the OAuth callback: checks the state, trades the code and keeps the tokens. Returns the server's id. */
export async function finishConnect(userId: string, params: URLSearchParams, cookie: string | undefined, fetcher: Fetch = fetch): Promise<string> {
  fetcher = guarded(fetcher);
  let pending: Pending | null = null;
  try {
    pending = cookie ? (JSON.parse(unseal(cookie, STATE_PURPOSE)) as Pending) : null;
  } catch {
    pending = null;
  }
  const state = params.get("state") ?? "";
  if (!pending || pending.exp < Date.now() || pending.userId !== userId || state.length !== pending.state.length || !timingSafeEqual(Buffer.from(state), Buffer.from(pending.state))) {
    throw new McpError("That sign-in link expired or belongs to another session; connect again.");
  }
  // RFC 9207: an answer from another sign-in service must not reach this one's token endpoint.
  const iss = params.get("iss");
  if (iss ? iss !== pending.issuer : pending.namesIssuer) throw new McpError("The answer came from a different sign-in service; connect again.");
  const error = params.get("error");
  if (error) throw new McpError(error === "access_denied" ? "Access wasn't allowed." : params.get("error_description") || error, 400, error);
  const code = params.get("code");
  if (!code) throw new McpError("The server sent no authorization code.");
  const row = await getRow(userId, pending.serverId);
  const found = await discover(new URL(row.url), fetcher);
  if (found.auth !== "oauth" || found.server.issuer !== pending.issuer) throw new McpError("The server's sign-in changed; connect again.");
  const tokens = await tokenRequest(
    found.server.tokenEndpoint,
    { grant_type: "authorization_code", client_id: pending.clientId, code, redirect_uri: redirectUri(), code_verifier: pending.verifier, resource: found.server.resource },
    fetcher,
  );
  await db
    .update(mcpServers)
    .set({
      issuer: pending.issuer,
      resource: pending.resource,
      clientId: pending.clientId,
      accessToken: seal(tokens.access_token, TOKEN_PURPOSE),
      accessExpiresAt: expiresAt(tokens),
      refreshToken: tokens.refresh_token ? seal(tokens.refresh_token, TOKEN_PURPOSE) : null,
      scope: tokens.scope ?? found.server.scopes.join(" "),
      problem: null,
      updatedAt: new Date(),
    })
    .where(eq(mcpServers.id, row.id));
  return row.id;
}

// --- Servers ---

type Row = typeof mcpServers.$inferSelect;

async function getRow(userId: string, id: string): Promise<Row> {
  const [row] = await db.select().from(mcpServers).where(and(eq(mcpServers.userId, userId), eq(mcpServers.id, id)));
  if (!row) throw new McpError("No such server.", 404);
  return row;
}

export type ServerView = {
  id: string;
  name: string;
  label: string;
  url: string;
  auth: "oauth" | "none";
  connected: boolean;
  problem: string | null;
  scope: string | null;
};

const unexpired = (row: Row) => Boolean(row.accessExpiresAt && row.accessExpiresAt.getTime() > Date.now());

const connected = (row: Row) => row.auth === "none" || Boolean(row.accessToken && (row.refreshToken || unexpired(row)));

export function view(row: Row): ServerView {
  return { id: row.id, name: row.name, label: row.label, url: row.url, auth: row.auth, connected: connected(row), problem: row.problem, scope: row.scope };
}

export async function listServers(userId: string): Promise<ServerView[]> {
  const rows = await db.select().from(mcpServers).where(eq(mcpServers.userId, userId)).orderBy(mcpServers.createdAt);
  return rows.map(view);
}

/** Adds a server after checking how it signs in; one that needs OAuth still has to be connected. */
export async function addServer(
  userId: string,
  input: { url: string; name?: string; label?: string },
  reserved: Iterable<string>,
  fetcher: Fetch = fetch,
): Promise<ServerView> {
  const url = serverUrl(input.url);
  const reservedNames = [...reserved];
  const check = (rows: Row[]) => {
    if (rows.length >= MAX_SERVERS) throw new McpError(`You can connect up to ${MAX_SERVERS} servers.`);
    if (rows.some((r) => r.url === url.toString())) throw new McpError("That server is already added.");
    return [...reservedNames, ...rows.map((r) => r.name)];
  };
  // Checked once before the slow discovery and again, under a lock on the user, before saving.
  const before = check(await db.select().from(mcpServers).where(eq(mcpServers.userId, userId)));
  if (input.name?.trim()) checkName(input.name, before);
  const found = await discover(url, fetcher);
  const resourceName = found.auth === "oauth" ? found.server.resourceName : undefined;
  const label = input.label?.trim().slice(0, 60) || resourceName || url.host;
  return db.transaction(async (tx) => {
    await tx.select({ id: user.id }).from(user).where(eq(user.id, userId)).for("update");
    const taken = check(await tx.select().from(mcpServers).where(eq(mcpServers.userId, userId)));
    const name = checkName(input.name?.trim() || nameFrom(url, resourceName), taken);
    const [row] = await tx
      .insert(mcpServers)
      .values({
        id: randomUUID(),
        userId,
        name,
        label,
        url: url.toString(),
        auth: found.auth,
        ...(found.auth === "oauth" ? { resource: found.server.resource, issuer: found.server.issuer } : {}),
      })
      .returning();
    return view(row!);
  });
}

/** Forgets a server and, as a courtesy, revokes its refresh token. */
export async function removeServer(userId: string, id: string, fetcher: Fetch = fetch): Promise<void> {
  fetcher = guarded(fetcher);
  const [row] = await db.delete(mcpServers).where(and(eq(mcpServers.userId, userId), eq(mcpServers.id, id))).returning();
  if (!row?.refreshToken || !row.clientId) return;
  try {
    const found = await discover(new URL(row.url), fetcher);
    if (found.auth !== "oauth" || found.server.issuer !== row.issuer || !found.server.revocationEndpoint) return;
    await fetcher(found.server.revocationEndpoint, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ token: unseal(row.refreshToken, TOKEN_PURPOSE), token_type_hint: "refresh_token", client_id: row.clientId }),
      signal: AbortSignal.timeout(5_000),
    });
  } catch {
    // The user can still remove this app on the server's side.
  }
}

// --- Tokens for the backend ---

const fresh = (row: Row) => Boolean(row.accessExpiresAt && row.accessExpiresAt.getTime() - Date.now() > EXPIRY_MARGIN_MS);

// Refresh tokens may rotate with no reuse window, so one refresh per server at a time:
// this map within a process, the row lock across replicas.
const refreshing = new Map<string, Promise<Row>>();

async function refresh(id: string, fetcher: Fetch): Promise<Row> {
  return db.transaction(async (tx) => {
    const [row] = await tx.select().from(mcpServers).where(eq(mcpServers.id, id)).for("update");
    if (!row) throw new McpError("No such server.", 404);
    if (fresh(row) || !row.refreshToken || !row.clientId) return row;
    const problem = async (text: string) => {
      const [updated] = await tx
        .update(mcpServers)
        .set({ accessToken: null, accessExpiresAt: null, refreshToken: null, problem: text, updatedAt: new Date() })
        .where(eq(mcpServers.id, id))
        .returning();
      return updated!;
    };
    let found: Discovery;
    try {
      found = await discover(new URL(row.url), fetcher);
    } catch {
      return row; // try again later
    }
    if (found.auth !== "oauth") return row;
    // A refresh token only goes back to the service that issued it.
    if (found.server.issuer !== row.issuer) return problem("The server's sign-in changed; connect it again.");
    try {
      const tokens = await tokenRequest(
        found.server.tokenEndpoint,
        { grant_type: "refresh_token", client_id: row.clientId, refresh_token: unseal(row.refreshToken, TOKEN_PURPOSE), resource: found.server.resource },
        fetcher,
      );
      const [updated] = await tx
        .update(mcpServers)
        .set({
          accessToken: seal(tokens.access_token, TOKEN_PURPOSE),
          accessExpiresAt: expiresAt(tokens),
          ...(tokens.refresh_token ? { refreshToken: seal(tokens.refresh_token, TOKEN_PURPOSE) } : {}),
          ...(tokens.scope ? { scope: tokens.scope } : {}),
          problem: null,
          updatedAt: new Date(),
        })
        .where(eq(mcpServers.id, id))
        .returning();
      return updated!;
    } catch (e) {
      if (e instanceof McpError && (e.code === "invalid_grant" || e.code === "invalid_client")) return problem("Access ended; connect it again.");
      throw e;
    }
  });
}

function refreshOnce(id: string, fetcher: Fetch): Promise<Row> {
  const running = refreshing.get(id);
  if (running) return running;
  const promise = refresh(id, fetcher).finally(() => refreshing.delete(id));
  refreshing.set(id, promise);
  return promise;
}

export type ServerAccess = { id: string; name: string; label: string; url: string; accessToken: string | null; expiresAt: number | null; connected: boolean };

/** The user's servers with access tokens, renewed when close to expiry, for the backend. */
export async function serversWithTokens(userId: string, fetcher: Fetch = fetch): Promise<ServerAccess[]> {
  fetcher = guarded(fetcher);
  const rows = await db.select().from(mcpServers).where(eq(mcpServers.userId, userId)).orderBy(mcpServers.createdAt);
  // All at once: a slow sign-in service mustn't hold up the others.
  return Promise.all(rows.map((row) => access(row, fetcher)));
}

async function access(row: Row, fetcher: Fetch): Promise<ServerAccess> {
  if (row.auth === "oauth" && row.accessToken && !fresh(row)) {
    try {
      row = await refreshOnce(row.id, fetcher);
    } catch {
      // Leave it out this time; its token may still be refreshed on the next call.
    }
  }
  const usable = row.auth === "none" || (Boolean(row.accessToken) && unexpired(row));
  return {
    id: row.id,
    name: row.name,
    label: row.label,
    url: row.url,
    accessToken: row.auth === "oauth" && usable ? unseal(row.accessToken!, TOKEN_PURPOSE) : null,
    expiresAt: row.auth === "oauth" && usable ? row.accessExpiresAt!.getTime() : null,
    connected: usable,
  };
}
