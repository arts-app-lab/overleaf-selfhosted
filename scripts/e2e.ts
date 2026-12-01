// End-to-end check of a hosted install, as a new user would get it:
//   bun run setup --domain localhost   (Caddy serves https://localhost with its own CA)
//   bun run test:e2e
// Drives the MCP server over HTTPS with the bearer token: handshake, create a
// project, write main.tex, compile it, delete it. Plus: no token -> 401, web UI up,
// user:add returns a password link.
import { $ } from "bun";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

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
check("MCP rejects a missing token", (await insecure(`${base}/mcp`, { method: "POST", body: "{}" })).status === 401);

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

const add = await $`bun run user:add e2e-${Date.now()}@example.com`.cwd(ROOT).nothrow().text();
check("user:add returns a set-password link", /set-password|setNewPassword|\/user\/(activate|password)/.test(add), add);

console.log(failed ? `\n${failed} failed` : "\nall passed");
process.exit(failed ? 1 : 0);
