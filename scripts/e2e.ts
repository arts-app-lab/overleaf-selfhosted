// End-to-end check of a hosted install, as a new user would get it:
//   bun run setup --domain localhost   (Caddy serves https://localhost with its own CA)
//   bun run test:e2e
// Drives the MCP server over HTTPS with the bearer token: handshake, create a
// project, write main.tex, compile it, delete it. Plus: no token -> 401, web UI up,
// user:add returns a password link. OAuth: two Overleaf users each sign in through the
// connector flow (discovery, registration, PKCE, sign-in form) and see only their own projects.
import { $ } from "bun";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { FormLoginProvider, connectWithOAuth } from "../mcp-client/src/oauth/test-client.ts";

const ROOT = join(import.meta.dir, "..");
const env = Object.fromEntries(
  readFileSync(join(ROOT, ".env"), "utf8").split("\n").filter((l) => l.includes("=")).map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]),
);
const base = `https://${env.OVERLEAF_DOMAIN ?? "localhost"}`;
// Caddy's local CA for "localhost" is not trusted by the test runner.
const insecure: typeof fetch = ((url: string | URL | Request, init?: RequestInit) =>
  fetch(url, { ...init, tls: { rejectUnauthorized: false } } as RequestInit)) as typeof fetch;

let failed = 0;
const check = (label: string, ok: boolean, detail = "") => {
  console.log(`${ok ? "PASS" : "FAIL"}  ${label}${ok ? "" : `  ${detail.slice(0, 400)}`}`);
  if (!ok) failed++;
};

check("web UI over HTTPS", (await insecure(`${base}/login`)).status === 200);
const noToken = await insecure(`${base}/mcp`, { method: "POST", body: "{}" });
check("MCP rejects a missing token", noToken.status === 401);
check("401 points at OAuth metadata (WWW-Authenticate)", /resource_metadata="[^"]+\/.well-known\/oauth-protected-resource\/mcp"/.test(noToken.headers.get("www-authenticate") ?? ""), noToken.headers.get("www-authenticate") ?? "none");
const asMeta = (await (await insecure(`${base}/.well-known/oauth-authorization-server`)).json().catch(() => ({}))) as Record<string, string>;
check("OAuth server metadata via Caddy", asMeta.authorization_endpoint === `${base}/mcp/oauth/authorize`, JSON.stringify(asMeta));
check("Overleaf still owns /register", !(await insecure(`${base}/register`)).headers.get("content-type")?.includes("json"));

const transport = new StreamableHTTPClientTransport(new URL(`${base}/mcp`), {
  fetch: insecure,
  requestInit: { headers: { Authorization: `Bearer ${env.MCP_TOKEN}` } },
});
const client = new Client({ name: "e2e", version: "0" });
await client.connect(transport);
const call = async (name: string, args: Record<string, unknown> = {}) => {
  const r = (await client.callTool({ name, arguments: args })) as { isError?: boolean; content: { text?: string }[] };
  return { ok: !r.isError, text: r.content.map((c) => c.text ?? "").join("\n") };
};

const { tools } = await client.listTools();
check("MCP handshake over HTTPS with token", tools.length > 20, `${tools.length} tools`);

// claude.ai / Desktop connector style: token in the URL, no headers.
const urlClient = new Client({ name: "e2e-connector", version: "0" });
await urlClient.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp/${env.MCP_TOKEN}`), { fetch: insecure }));
check("connector URL with token in path", (await urlClient.listTools()).tools.length > 20);
await urlClient.close();
check("connector URL with a wrong token is rejected", (await insecure(`${base}/mcp/not-the-token`, { method: "POST", body: "{}" })).status === 401);

let r = await call("overleaf_create_project", { name: `e2e-${Date.now()}` });
const id = /\(([0-9a-f]{24})\)/.exec(r.text)?.[1];
check("create project", r.ok && Boolean(id), r.text);

r = await call("overleaf_write_file", {
  filePath: "main.tex",
  content: "\\documentclass{article}\\begin{document}Hello from the MCP server.\\end{document}\n",
  force: true,
});
check("write main.tex", r.ok, r.text);

r = await call("overleaf_compile", {});
check("compile", r.ok && !/error/i.test(r.text.split("\n")[0]), r.text);

r = await call("overleaf_list_projects", {});
check("list projects", r.ok && Boolean(id && r.text.includes(id)), r.text);

r = await call("overleaf_delete_project", { projectId: id, confirm: true, permanent: true });
check("delete project", r.ok, r.text);
await client.close();

const secondEmail = `e2e-${Date.now()}@example.com`;
const add = await $`bun run user:add ${secondEmail}`.cwd(ROOT).nothrow().text();
check("user:add returns a set-password link", /set-password|setNewPassword|\/user\/(activate|password)/.test(add), add);

// ---------- OAuth: each person acts as their own Overleaf account ----------
// Give the new user a password the way the set-password link would.
const secondPassword = `pw-${crypto.randomUUID()}`;
const resetToken = /[?&]token=([^&\s]+)/.exec(add)?.[1];
const local = `http://127.0.0.1:${env.OVERLEAF_PORT ?? "8600"}`;
const loginPage = await fetch(`${local}/login`);
const cookie = loginPage.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");
const csrfToken = /ol-csrfToken" content="([^"]+)"/.exec(await loginPage.text())?.[1] ?? "";
const setPw = await fetch(`${local}/user/password/set`, {
  method: "POST",
  headers: { cookie, "content-type": "application/json", "x-csrf-token": csrfToken },
  body: JSON.stringify({ passwordResetToken: decodeURIComponent(resetToken ?? ""), password: secondPassword, email: secondEmail }),
});
check("second user sets a password", setPw.ok, `${setPw.status} ${await setPw.text()}`);

const oauthAs = async (email: string, password: string) => {
  const provider = new FormLoginProvider(email, password, insecure);
  const c = await connectWithOAuth(`${base}/mcp`, provider, insecure);
  const callAs = async (name: string, args: Record<string, unknown> = {}) => {
    const res = (await c.callTool({ name, arguments: args })) as { isError?: boolean; content: { text?: string }[] };
    return { ok: !res.isError, text: res.content.map((x) => x.text ?? "").join("\n") };
  };
  return { c, provider, callAs };
};
try {
  const admin = await oauthAs(env.OVERLEAF_EMAIL, env.OVERLEAF_PASSWORD);
  check("OAuth sign-in as the admin (connector URL only, no token)", (await admin.c.listTools()).tools.length > 20);
  const second = await oauthAs(secondEmail, secondPassword);
  check("OAuth sign-in as a second user", (await second.c.listTools()).tools.length > 20);

  const adminProj = `e2e-admin-${Date.now()}`;
  const secondProj = `e2e-user-${Date.now()}`;
  const a = await admin.callAs("overleaf_create_project", { name: adminProj });
  const b = await second.callAs("overleaf_create_project", { name: secondProj });
  check("each user creates a project over OAuth", a.ok && b.ok, `${a.text} | ${b.text}`);
  const la = await admin.callAs("overleaf_list_projects");
  const lb = await second.callAs("overleaf_list_projects");
  check("admin sees own project, not the other user's", la.text.includes(adminProj) && !la.text.includes(secondProj), la.text);
  check("second user sees own project, not the admin's", lb.text.includes(secondProj) && !lb.text.includes(adminProj), lb.text);

  const wrong = new FormLoginProvider(secondEmail, "not-the-password", insecure);
  const rejected = await connectWithOAuth(`${base}/mcp`, wrong, insecure).then(() => "", (e) => String(e));
  check("wrong password is refused on the sign-in page", /did not accept/.test(rejected), rejected);

  for (const [who, created] of [[admin, a], [second, b]] as const) {
    const pid = /\(([0-9a-f]{24})\)/.exec(created.text)?.[1];
    if (pid) await who.callAs("overleaf_delete_project", { projectId: pid, confirm: true, permanent: true });
  }
  await admin.c.close();
  await second.c.close();
} catch (err) {
  check("OAuth flow", false, err instanceof Error ? (err.stack ?? err.message) : String(err));
}

console.log(failed ? `\n${failed} failed` : "\nall passed");
process.exit(failed ? 1 : 0);
