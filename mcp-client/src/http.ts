#!/usr/bin/env node
// Streamable-HTTP entry point for hosting the MCP server next to Overleaf.
// Auth: `Authorization: Bearer $MCP_TOKEN` on /mcp, or the token in the path, /mcp/$MCP_TOKEN,
// for clients that only take a URL (claude.ai / Claude Desktop custom connectors). All sessions act as the one
// Overleaf account in OVERLEAF_EMAIL / OVERLEAF_PASSWORD and share its project selection.
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { randomUUID, timingSafeEqual } from "node:crypto";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { isInitializeRequest } from "@modelcontextprotocol/sdk/types.js";
import { AppContext } from "./context.js";
import { registerTools } from "./tools/index.js";
import { VERSION } from "./version.js";

const PORT = Number(process.env.MCP_PORT ?? 8765);
const HOST = process.env.MCP_HOST ?? "0.0.0.0";
const TOKEN = process.env.MCP_TOKEN ?? "";
if (TOKEN.length < 16) {
  process.stderr.write("MCP_TOKEN must be set (16+ characters); `bun run setup` generates one.\n");
  process.exit(1);
}

const context = new AppContext();
const transports = new Map<string, StreamableHTTPServerTransport>();

function sameToken(candidate: string): boolean {
  const got = Buffer.from(candidate);
  const want = Buffer.from(TOKEN);
  return got.length === want.length && timingSafeEqual(got, want);
}
function authorized(req: IncomingMessage, pathToken: string | undefined): boolean {
  if (pathToken !== undefined) return sameToken(decodeURIComponent(pathToken));
  return sameToken((req.headers.authorization ?? "").replace(/^Bearer\s+/i, ""));
}

function send(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
}

async function readJson(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  const raw = Buffer.concat(chunks).toString("utf8");
  return raw ? JSON.parse(raw) : undefined;
}

const http = createServer(async (req, res) => {
  try {
    const url = new URL(req.url ?? "/", "http://x");
    if (url.pathname === "/healthz") return send(res, 200, { ok: true, version: VERSION });
    const route = /^\/mcp(?:\/([^/]+))?\/?$/.exec(url.pathname);
    if (!route) return send(res, 404, { error: "not found" });
    if (!authorized(req, route[1])) return send(res, 401, { error: "missing or wrong token" });

    const sid = req.headers["mcp-session-id"] as string | undefined;
    const body = req.method === "POST" ? await readJson(req) : undefined;
    let transport = sid ? transports.get(sid) : undefined;

    if (!transport) {
      if (req.method !== "POST" || !isInitializeRequest(body)) {
        return send(res, 400, { jsonrpc: "2.0", error: { code: -32000, message: "unknown or missing session" }, id: null });
      }
      const t = new StreamableHTTPServerTransport({
        sessionIdGenerator: () => randomUUID(),
        onsessioninitialized: (id) => void transports.set(id, t),
      });
      t.onclose = () => { if (t.sessionId) transports.delete(t.sessionId); };
      const server = new McpServer({ name: "overleaf-claude-mcp", version: VERSION });
      registerTools(server, context);
      await server.connect(t);
      transport = t;
    }
    await transport.handleRequest(req, res, body);
  } catch (err) {
    process.stderr.write(`${err instanceof Error ? (err.stack ?? err.message) : String(err)}\n`);
    if (!res.headersSent) send(res, 500, { error: "internal error" });
  }
});

http.listen(PORT, HOST, () => process.stderr.write(`overleaf MCP on http://${HOST}:${PORT}/mcp\n`));
