"use client";

import { Loader2, Plus } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { api, Badge, Row, Section } from "@/components/settings/parts";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";

type Server = {
  id: string;
  name: string;
  label: string;
  url: string;
  auth: "oauth" | "none";
  connected: boolean;
  problem: string | null;
  scope: string | null;
};

/** The MCP servers the user connected; each becomes a skill the assistant can run. */
export function McpServers() {
  const [servers, setServers] = useState<Server[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  // Only the latest request counts, so a slow one can't bring back a removed server.
  const latest = useRef(0);
  const load = useCallback(() => {
    const request = ++latest.current;
    return api<{ servers: Server[] }>("/api/mcp/servers").then(
      (r) => {
        if (request !== latest.current) return;
        setServers(r.servers);
        setError(null);
      },
      (e: Error) => {
        if (request === latest.current) setError(e.message);
      },
    );
  }, []);

  useEffect(() => {
    void load();
    // The OAuth callback comes back here with ?mcp=connected or an error message.
    const url = new URL(window.location.href);
    const result = url.searchParams.get("mcp");
    if (result) {
      if (result === "connected") toast.success("MCP server connected");
      else toast.error(result);
      url.searchParams.delete("mcp");
      history.replaceState(null, "", url.toString());
    }
  }, [load]);

  if (!servers && error)
    return (
      <div className="flex items-center gap-3">
        <p className="text-sm text-destructive">{error}</p>
        <Button variant="outline" size="sm" onClick={() => void load()}>
          Try again
        </Button>
      </div>
    );
  if (!servers) return <Loader2 className="size-5 animate-spin text-muted-foreground" />;

  return (
    <div className="grid gap-6">
      <Section
        title="Servers"
        description="Each server's tools become commands the assistant can run, named after the server (for example openreader docs list). It acts as you, with what you approve when you connect."
      >
        {error && (
          <p className="px-5 py-3 text-sm text-destructive">
            {error}{" "}
            <button type="button" className="underline underline-offset-2" onClick={() => void load()}>
              Try again
            </button>
          </p>
        )}
        {servers.length === 0 && <p className="px-5 py-4 text-sm text-muted-foreground">No servers yet. Add one below.</p>}
        {servers.map((s) => (
          <ServerRow key={s.id} server={s} onChange={load} />
        ))}
      </Section>
      <AddServer onAdded={load} />
    </div>
  );
}

function ServerRow({ server, onChange }: { server: Server; onChange: () => Promise<unknown> }) {
  const [busy, setBusy] = useState(false);
  const host = new URL(server.url).host;
  const badge = server.connected ? (
    <Badge tone="ok">Connected</Badge>
  ) : server.problem ? (
    <Badge tone="warn">Reconnect</Badge>
  ) : (
    <Badge tone="muted">Not connected</Badge>
  );
  return (
    <Row
      label={server.label}
      badge={badge}
      description={
        <>
          <code className="text-foreground/80">{server.name}</code> · {host}
          {server.problem && <span className="mt-1 block text-amber-700 dark:text-warning">{server.problem}</span>}
        </>
      }
    >
      <div className="flex flex-wrap gap-2 sm:justify-end">
        {server.auth === "oauth" && (
          <Button asChild size="sm" variant={server.connected ? "ghost" : "default"}>
            <a href={`/api/mcp/servers/${server.id}/connect`}>{server.connected ? "Reconnect" : "Connect"}</a>
          </Button>
        )}
        <Button
          variant="outline"
          size="sm"
          disabled={busy}
          onClick={async () => {
            setBusy(true);
            try {
              await api(`/api/mcp/servers/${server.id}`, { method: "DELETE" });
              toast.success(`${server.label} removed`);
              await onChange();
            } catch (e) {
              toast.error(e instanceof Error ? e.message : "Couldn't remove the server");
            } finally {
              setBusy(false);
            }
          }}
        >
          Remove
        </Button>
      </div>
    </Row>
  );
}

function AddServer({ onAdded }: { onAdded: () => Promise<unknown> }) {
  const [url, setUrl] = useState("");
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);

  const add = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    try {
      const { server } = await api<{ server: Server }>("/api/mcp/servers", {
        method: "POST",
        body: JSON.stringify({ url, ...(name.trim() ? { name: name.trim() } : {}) }),
      });
      setUrl("");
      setName("");
      await onAdded();
      // A server that signs in over OAuth goes straight to its approval page, on another site.
      // eslint-disable-next-line @next/next/no-location-assign-relative-destination -- the route redirects off-site
      if (server.auth === "oauth" && !server.connected) window.location.href = `/api/mcp/servers/${server.id}/connect`;
      else toast.success(`${server.label} added`);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Couldn't add the server");
    } finally {
      setBusy(false);
    }
  };

  return (
    <Section title="Add a server" description="Paste the server's streamable HTTP URL. If it asks you to sign in, you'll approve this app there.">
      <form onSubmit={add} className="grid gap-3 px-4 py-4 sm:grid-cols-[1fr_10rem_auto] sm:px-5">
        <Input
          type="url"
          required
          disabled={busy}
          placeholder="https://example.com/mcp"
          aria-label="Server URL"
          value={url}
          onChange={(e) => setUrl(e.target.value)}
        />
        <Input
          disabled={busy}
          placeholder="Name (optional)"
          aria-label="Command name"
          pattern="[a-z][a-z0-9\-]{1,29}"
          title="Lowercase letters, digits and dashes"
          value={name}
          onChange={(e) => setName(e.target.value)}
        />
        <Button type="submit" disabled={busy || !url.trim()}>
          {busy ? <Loader2 className="animate-spin" /> : <Plus />}
          Add
        </Button>
      </form>
    </Section>
  );
}
