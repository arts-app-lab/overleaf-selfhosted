// Offline check of hosted OAuth: a fake Overleaf (login form, per-user project
// list) and the real hosted server, driven by the SDK client like Claude Code.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createServer, type Server } from "node:http";
import { createHash, randomBytes } from "node:crypto";
import type { AddressInfo } from "node:net";
import { check, report } from "./shared-checks.js";

const listen = (s: Server) =>
  new Promise<number>((resolve) => s.listen(0, "127.0.0.1", () => resolve((s.address() as AddressInfo).port)));

// ---------- fake Overleaf ----------
const USERS: Record<string, { password: string; id: string; projects: string[] }> = {
  "alice@example.com": { password: "alice-pw", id: "a".repeat(24), projects: ["Alice thesis"] },
  "bob@example.com": { password: "bob-pw", id: "b".repeat(24), projects: ["Bob paper", "Bob slides"] },
};
const sids = new Map<string, string>();
const attr = (s: string) => s.replace(/&/g, "&amp;").replace(/"/g, "&quot;");
const overleaf = createServer(async (req, res) => {
  const sid = /overleaf\.sid=([^;]+)/.exec(req.headers.cookie ?? "")?.[1];
  const email = sid ? sids.get(sid) : undefined;
  const url = new URL(req.url ?? "/", "http://x");
  if (url.pathname === "/login" && req.method === "GET") {
    res.writeHead(200, { "content-type": "text/html", "set-cookie": "overleaf.sid=anon; Path=/" });
    return res.end(`<meta name="ol-csrfToken" content="csrf">`);
  }
  if (url.pathname === "/login" && req.method === "POST") {
    let raw = "";
    for await (const c of req) raw += c;
    const { email: e, password } = JSON.parse(raw) as { email: string; password: string };
    if (USERS[e]?.password !== password) return res.writeHead(401).end("{}");
    const fresh = randomBytes(16).toString("hex");
    sids.set(fresh, e);
    res.writeHead(200, { "content-type": "application/json", "set-cookie": `overleaf.sid=${fresh}; Path=/; Max-Age=432000` });
    return res.end(`{"redir":"/project"}`);
  }
  if (url.pathname === "/project" && email) {
    const u = USERS[email]!;
    const blob = { projects: u.projects.map((name, i) => ({ id: createHash("md5").update(name).digest("hex").slice(0, 24), name, lastUpdated: `2026-01-0${i + 1}` })) };
    res.writeHead(200, { "content-type": "text/html" });
    return res.end(`<meta name="ol-user_id" content="${u.id}"><meta name="ol-csrfToken" content="csrf"><meta name="ol-prefetchedProjectsBlob" data-type="json" content="${attr(JSON.stringify(blob))}">`);
  }
  if (email) return res.writeHead(404).end("not in the fake");
  res.writeHead(302, { location: "/login" }).end();
});
const olPort = await listen(overleaf);

const home = fs.mkdtempSync(path.join(os.tmpdir(), "oauth-check-"));
process.env.OVERLEAF_BASE_URL = `http://127.0.0.1:${olPort}`;
process.env.OVERLEAF_HOME_DIR = home;
delete process.env.OVERLEAF_EMAIL;
delete process.env.OVERLEAF_PASSWORD;
const { createHostedServer } = await import("../hosted.js");
const { FormLoginProvider, connectWithOAuth } = await import("../oauth/test-client.js");

const TOKEN = "t".repeat(32);
async function start() {
  const probe = createServer();
  const port = await listen(probe);
  await new Promise((r) => probe.close(r));
  const { server } = createHostedServer({ token: TOKEN, publicUrl: `http://127.0.0.1:${port}`, homeDir: home });
  await new Promise<void>((r) => server.listen(port, "127.0.0.1", () => r()));
  return { server, base: `http://127.0.0.1:${port}` };
}
let { server, base } = await start();

// ---------- discovery ----------
const unauth = await fetch(`${base}/mcp`, { method: "POST", body: "{}" });
const www = unauth.headers.get("www-authenticate") ?? "";
check("401 without credentials", unauth.status === 401);
check("401 carries WWW-Authenticate with resource_metadata", www.includes(`resource_metadata="${base}/.well-known/oauth-protected-resource/mcp"`), www);
const prm = (await (await fetch(`${base}/.well-known/oauth-protected-resource/mcp`)).json()) as { resource: string; authorization_servers: string[] };
check("protected-resource metadata", prm.resource === `${base}/mcp` && prm.authorization_servers[0] === base, JSON.stringify(prm));
const asm = (await (await fetch(`${base}/.well-known/oauth-authorization-server`)).json()) as Record<string, string>;
check("authorization endpoints live under /mcp/oauth", asm.authorization_endpoint === `${base}/mcp/oauth/authorize` && asm.token_endpoint === `${base}/mcp/oauth/token`, JSON.stringify(asm));

// ---------- full SDK flow, two users ----------
const text = (r: unknown) => ((r as { content: { text?: string }[] }).content ?? []).map((c) => c.text ?? "").join("\n");
const alice = new FormLoginProvider("alice@example.com", "alice-pw");
const aliceClient = await connectWithOAuth(`${base}/mcp`, alice);
check("alice connects via OAuth", (await aliceClient.listTools()).tools.length > 20);
const bob = new FormLoginProvider("BOB@example.com", "bob-pw");
const bobClient = await connectWithOAuth(`${base}/mcp`, bob);
const aliceList = text(await aliceClient.callTool({ name: "overleaf_list_projects", arguments: {} }));
const bobList = text(await bobClient.callTool({ name: "overleaf_list_projects", arguments: {} }));
check("alice sees only her projects", aliceList.includes("Alice thesis") && !aliceList.includes("Bob"), aliceList);
check("bob sees only his projects", bobList.includes("Bob paper") && !bobList.includes("Alice"), bobList);
check("no password is stored", !fs.readFileSync(path.join(home, "oauth.json"), "utf8").includes("alice-pw"));
check("per-user cookie jar", fs.existsSync(path.join(home, "users", "a".repeat(24), "session.json")));

// selection is per session
const pick = (c: typeof aliceClient, name: string) => c.callTool({ name: "overleaf_select_project", arguments: { query: name } });
await pick(aliceClient, "Alice thesis");
await pick(bobClient, "Bob slides");
const aliceCur = text(await aliceClient.callTool({ name: "overleaf_current_project", arguments: {} }));
check("project selection is per session", aliceCur.includes("Alice thesis"), aliceCur);

// session hijack: bob's token on alice's session id
const aliceSid = (aliceClient.transport as { sessionId?: string }).sessionId!;
const hijack = await fetch(`${base}/mcp`, {
  method: "POST",
  headers: { authorization: `Bearer ${bob.saved!.access_token}`, "mcp-session-id": aliceSid, "content-type": "application/json", accept: "application/json, text/event-stream" },
  body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
});
check("another user's token can't use a session", hijack.status === 404, String(hijack.status));

// ---------- negative paths ----------
const wrong = new FormLoginProvider("alice@example.com", "nope");
let wrongErr = "";
try {
  await connectWithOAuth(`${base}/mcp`, wrong);
} catch (err) {
  wrongErr = String(err);
}
check("wrong password re-shows the form with an error", /did not accept/.test(wrongErr), wrongErr);

const form = (body: Record<string, string>) =>
  fetch(`${base}/mcp/oauth/token`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(body) });
const clientId = String(alice.info!.client_id);
const r1 = await form({ grant_type: "refresh_token", refresh_token: alice.saved!.refresh_token!, client_id: clientId });
const refreshed = (await r1.json()) as { access_token?: string; refresh_token?: string };
check("refresh token grant", r1.ok && Boolean(refreshed.access_token), JSON.stringify(refreshed));
const r2 = await form({ grant_type: "refresh_token", refresh_token: alice.saved!.refresh_token!, client_id: clientId });
check("refresh tokens rotate (old one is rejected)", r2.status === 400);
const r3 = await form({ grant_type: "authorization_code", code: "bogus", code_verifier: "x", client_id: clientId });
check("bogus code rejected", r3.status === 400);
const badReg = await fetch(`${base}/mcp/oauth/register`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ redirect_uris: ["http://evil.example/cb"] }) });
check("plain-http non-loopback redirect refused at registration", badReg.status === 400);

// admin token still works
const adminRes = await fetch(`${base}/mcp/${TOKEN}`, {
  method: "POST",
  headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
  body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "x", version: "0" } } }),
});
check("MCP_TOKEN in the path still works", adminRes.ok, String(adminRes.status));

// ---------- restart keeps tokens ----------
await aliceClient.close();
await bobClient.close();
server.close();
server.closeAllConnections();
({ server, base } = await start());
const afterRestart = await fetch(`${base}/mcp`, {
  method: "POST",
  headers: { authorization: `Bearer ${refreshed.access_token}`, "content-type": "application/json", accept: "application/json, text/event-stream" },
  body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "x", version: "0" } } }),
});
check("access token survives a restart", afterRestart.ok, String(afterRestart.status));

// ---------- Overleaf signs the user out: tokens are dropped ----------
for (const [k, v] of sids) if (v === "alice@example.com") sids.delete(k);
const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
const { StreamableHTTPClientTransport } = await import("@modelcontextprotocol/sdk/client/streamableHttp.js");
const plain = new Client({ name: "x", version: "0" });
await plain.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: { authorization: `Bearer ${refreshed.access_token}` } } }));
const dead = await plain.callTool({ name: "overleaf_list_projects", arguments: {} });
check("signed-out Overleaf session gives a tool error", (dead as { isError?: boolean }).isError === true, text(dead));
const revoked = await fetch(`${base}/mcp`, { method: "POST", headers: { authorization: `Bearer ${refreshed.access_token}` }, body: "{}" });
check("...and the token is revoked so the client signs in again", revoked.status === 401, String(revoked.status));
const r4 = await form({ grant_type: "refresh_token", refresh_token: refreshed.refresh_token!, client_id: clientId });
check("...including the refresh token", r4.status === 400);

await plain.close();
server.close();
server.closeAllConnections();
overleaf.close();
overleaf.closeAllConnections();
fs.rmSync(home, { recursive: true, force: true });
report();
process.exit(process.exitCode ?? 0);
