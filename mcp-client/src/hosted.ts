// The hosted MCP server (streamable HTTP), used by http.ts. Two ways in:
//   - OAuth (the default for people): the client discovers /.well-known/oauth-*,
//     registers, and the user signs in with their own Overleaf account. Each MCP
//     session gets its own AppContext bound to that user's Overleaf session, with
//     its own project selection.
//   - MCP_TOKEN (admin / automation): `Authorization: Bearer $MCP_TOKEN`, or the
//     token in the path, /mcp/$MCP_TOKEN. These sessions act as the admin account
//     from OVERLEAF_EMAIL / OVERLEAF_PASSWORD and share its project selection.
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import path from "node:path";
import { randomUUID, timingSafeEqual } from "node:crypto";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { isInitializeRequest } from "@modelcontextprotocol/sdk/types.js";
import { AppContext } from "./context.js";
import { registerTools } from "./tools/index.js";
import { VERSION } from "./version.js";
import { OAuthServer } from "./oauth/server.js";
import { OAuthStore } from "./oauth/store.js";
import { overleafSessionAlive, overleafSignIn, type SignedIn } from "./oauth/overleaf.js";
import { startZotero } from "./zotero/hosted.js";

export interface HostedOptions {
  /** Shared admin token (16+ chars). */
  token: string;
  /** Public origin clients reach us at, e.g. https://overleaf.example.com. */
  publicUrl: string;
  /** Data directory (the /data volume): oauth.json and users/<key>/. */
  homeDir: string;
  /** Overrides for tests. */
  signIn?: (email: string, password: string) => Promise<SignedIn>;
  sessionAlive?: (userKey: string) => Promise<boolean>;
}

interface Session {
  transport: StreamableHTTPServerTransport;
  /** "admin" or the OAuth user key: a session only answers to the principal that opened it. */
  owner: string;
  lastSeen: number;
}

const IDLE_MS = 24 * 3_600_000;

function send(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  res.writeHead(status, { "content-type": "application/json", ...headers }).end(JSON.stringify(body));
}

async function readJson(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  const raw = Buffer.concat(chunks).toString("utf8");
  return raw ? JSON.parse(raw) : undefined;
}

export function createHostedServer(opts: HostedOptions): { server: Server; oauth: OAuthServer } {
  const store = new OAuthStore(path.join(opts.homeDir, "oauth.json"));
  const usersDir = path.join(opts.homeDir, "users");
  const sessionAlive = opts.sessionAlive ?? ((key: string) => overleafSessionAlive(store.userDir(key)));
  const oauth = new OAuthServer({
    publicUrl: opts.publicUrl,
    store,
    signIn: opts.signIn ?? ((email, password) => overleafSignIn(email, password, usersDir)),
    sessionAlive,
  });

  const adminContext = new AppContext();
  const zotero = startZotero(adminContext, opts.homeDir);
  const sessions = new Map<string, Session>();

  const sameToken = (candidate: string) => {
    const got = Buffer.from(candidate);
    const want = Buffer.from(opts.token);
    return got.length === want.length && timingSafeEqual(got, want);
  };

  /** "admin", an OAuth user key, or null with the reason for a 401. */
  function principal(req: IncomingMessage, pathToken: string | undefined): { owner: string } | { invalid: boolean } {
    if (pathToken !== undefined) return sameToken(decodeURIComponent(pathToken)) ? { owner: "admin" } : { invalid: true };
    const header = req.headers.authorization ?? "";
    const bearer = /^Bearer\s+(.+)$/i.exec(header)?.[1]?.trim();
    if (!bearer) return { invalid: false };
    if (sameToken(bearer)) return { owner: "admin" };
    const grant = oauth.verify(bearer);
    return grant ? { owner: `user:${grant.userKey}` } : { invalid: true };
  }

  function contextFor(owner: string): AppContext {
    if (owner === "admin") return adminContext;
    const userKey = owner.slice("user:".length);
    return new AppContext({
      homeDir: store.userDir(userKey),
      userBound: true,
      // Overleaf signed this user out: drop their tokens so the client gets a 401
      // and walks them through sign-in again.
      onSessionLost: async () => {
        if (!(await sessionAlive(userKey).catch(() => true))) await oauth.revokeUser(userKey);
      },
    });
  }

  setInterval(() => {
    const cutoff = Date.now() - IDLE_MS;
    for (const s of sessions.values()) if (s.lastSeen < cutoff) void s.transport.close();
  }, 3_600_000).unref();

  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? "/", "http://x");
      if (url.pathname === "/healthz") return send(res, 200, { ok: true, version: VERSION });
      if (url.pathname.startsWith("/mcp/zotero/")) return await zotero.handle(req, res, url);
      if (await oauth.handle(req, res, url)) return;

      const route = /^\/mcp(?:\/([^/]+))?\/?$/.exec(url.pathname);
      if (!route) return send(res, 404, { error: "not found" });
      const who = principal(req, route[1]);
      if (!("owner" in who)) {
        return send(res, 401, { error: who.invalid ? "invalid_token" : "unauthorized", error_description: "sign in with OAuth or send the MCP token" }, {
          "www-authenticate": oauth.challenge(who.invalid),
        });
      }

      const sid = req.headers["mcp-session-id"] as string | undefined;
      const body = req.method === "POST" ? await readJson(req) : undefined;
      const existing = sid ? sessions.get(sid) : undefined;
      if (existing && existing.owner !== who.owner) {
        return send(res, 404, { jsonrpc: "2.0", error: { code: -32001, message: "session not found" }, id: null });
      }
      let transport = existing?.transport;
      if (existing) existing.lastSeen = Date.now();

      if (!transport) {
        if (req.method !== "POST" || !isInitializeRequest(body)) {
          return send(res, 400, { jsonrpc: "2.0", error: { code: -32000, message: "unknown or missing session" }, id: null });
        }
        const t = new StreamableHTTPServerTransport({
          sessionIdGenerator: () => randomUUID(),
          onsessioninitialized: (id) => void sessions.set(id, { transport: t, owner: who.owner, lastSeen: Date.now() }),
        });
        t.onclose = () => {
          if (t.sessionId) sessions.delete(t.sessionId);
        };
        const mcp = new McpServer({ name: "overleaf-claude-mcp", version: VERSION });
        registerTools(mcp, contextFor(who.owner));
        await mcp.connect(t);
        transport = t;
      }
      await transport.handleRequest(req, res, body);
    } catch (err) {
      process.stderr.write(`${err instanceof Error ? (err.stack ?? err.message) : String(err)}\n`);
      if (!res.headersSent) send(res, 500, { error: "internal error" });
    }
  });
  return { server, oauth };
}
