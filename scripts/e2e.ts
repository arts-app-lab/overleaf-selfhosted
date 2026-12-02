// End-to-end check of a hosted install, as a new user would get it:
//   bun run setup --domain localhost   (Caddy serves https://localhost with its own CA)
//   bun run test:e2e
// Drives the MCP server over HTTPS with the bearer token: handshake, create a
// project, write main.tex, compile it, delete it. Plus: no token -> 401, web UI up,
// user:add returns a password link. OAuth: two Overleaf users each sign in through the
// connector flow (discovery, registration, PKCE, sign-in form) and see only their own projects.
// Backups: backup:schedule (with a local rclone remote), backup:now, retention, and
// create project -> backup -> delete -> restore.
import "./env-scrub.ts";
import { $ } from "bun";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { FormLoginProvider, connectWithOAuth } from "../mcp-client/src/oauth/test-client.ts";
import { MockZotero } from "../mcp-client/src/zotero/mock-server.ts";
import { publicOrigin } from "./urls.ts";

const ROOT = join(import.meta.dir, "..");
const env = Object.fromEntries(
  readFileSync(join(ROOT, ".env"), "utf8").split("\n").filter((l) => l.includes("=")).map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]),
);
// https://<domain>, plus :<OVERLEAF_HTTPS_PORT> when setup ran with --https-port.
const base = publicOrigin(env);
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

if (env.ZOTERO_API_BASE?.includes("host.docker.internal") && id) await zoteroE2E(id);
else console.log("SKIP  Zotero sync (set ZOTERO_API_BASE=http://host.docker.internal:<port> in .env to test against the mock API)");

r = await call("overleaf_delete_project", { projectId: id, confirm: true, permanent: true });
check("delete project", r.ok, r.text);
await client.close();

// ---------- scheduled backups ----------
const fresh = async () => {
  const c = new Client({ name: "e2e-backup", version: "0" });
  await c.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { fetch: insecure, requestInit: { headers: { Authorization: `Bearer ${env.MCP_TOKEN}` } } }));
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const res = (await c.callTool({ name, arguments: args })) as { isError?: boolean; content: { text?: string }[] };
    return { ok: !res.isError, text: res.content.map((x) => x.text ?? "").join("\n") };
  };
  return { call, close: () => c.close() };
};
const run = (cmd: string[]) => $`bun run ${cmd}`.cwd(ROOT).nothrow().quiet();
const sched = join(ROOT, "backups/scheduled");
const stampsIn = (d: string) => (existsSync(d) ? readdirSync(d).filter((n) => /^\d{4}-/.test(n)).sort() : []);

let bc = await fresh();
r = await bc.call("overleaf_create_project", { name: `e2e-backup-${Date.now()}` });
const keepId = /\(([0-9a-f]{24})\)/.exec(r.text)?.[1];
check("backup: create project", r.ok && Boolean(keepId), r.text);

let out = await run(["backup:schedule", "--every", "1h", "--keep", "2", "--remote", ":local:/backups/_remote"]);
check("backup:schedule", out.exitCode === 0, out.stderr.toString() + out.stdout.toString());
const profiles = readFileSync(join(ROOT, ".env"), "utf8").match(/^COMPOSE_PROFILES=(.*)$/m)?.[1] ?? "";
check("COMPOSE_PROFILES keeps hosted and adds backup", profiles.split(",").includes("hosted") && profiles.split(",").includes("backup"), profiles);
const ps = await $`docker compose ps --status running --services`.cwd(ROOT).nothrow().text();
check("backup service running", ps.split("\n").includes("backup"), ps);

out = await run(["backup:now", "--json"]);
const nowJson = (() => { try { return JSON.parse(out.stdout.toString()); } catch { return {}; } })();
check("backup:now --json", out.exitCode === 0 && nowJson.ok === true && typeof nowJson.stamp === "string", out.stderr.toString() + out.stdout.toString());
const latest = stampsIn(sched).pop() ?? "";
check("backup:now --json names the newest backup", nowJson.stamp === latest, `${nowJson.stamp} vs ${latest}`);
const files = latest ? readdirSync(join(sched, latest)) : [];
check("scheduled archive written", ["mongo.archive.gz", "sharelatex-data.tgz", "env"].every((f) => files.includes(f)), `${latest}: ${files}`);
const remoteFiles = latest && existsSync(join(sched, "_remote", latest)) ? readdirSync(join(sched, "_remote", latest)) : [];
check("remote copy has data but no env", remoteFiles.includes("mongo.archive.gz") && !remoteFiles.includes("env"), `${remoteFiles}`);

await run(["backup:now"]);
await run(["backup:now"]);
check("retention keeps BACKUP_KEEP=2", stampsIn(sched).length === 2 && stampsIn(join(sched, "_remote")).length === 2, `${stampsIn(sched)} / ${stampsIn(join(sched, "_remote"))}`);
out = await run(["backup:list", "--json"]);
const listJson = (() => { try { return JSON.parse(out.stdout.toString()); } catch { return {}; } })();
const newest = stampsIn(sched).pop();
check(
  "backup:list --json shows local and remote",
  listJson.ok === true && listJson.local?.some((b: { stamp: string }) => b.stamp === newest) && listJson.remote?.includes(newest),
  out.stdout.toString(),
);
out = await run(["restore", "latest", "--json"]);
const refuse = (() => { try { return JSON.parse(out.stdout.toString()); } catch { return {}; } })();
check("restore without --yes fails with a next step", out.exitCode !== 0 && refuse.ok === false && /--yes/.test(refuse.next ?? ""), out.stdout.toString());

r = await bc.call("overleaf_delete_project", { projectId: keepId, confirm: true, permanent: true });
check("backup: delete project", r.ok, r.text);
await bc.close();

out = await run(["restore", "latest", "--yes"]);
check("restore latest --yes", out.exitCode === 0, out.stderr.toString() + out.stdout.toString());
bc = await fresh();
r = await bc.call("overleaf_list_projects", {});
check("project is back after restore", r.ok && Boolean(keepId && r.text.includes(keepId)), r.text);
await bc.close();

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
  // A brand-new account has no projects: status and list must say so, not fail.
  const fresh = await second.callAs("overleaf_status", {});
  check("new user with no projects: status connects", fresh.ok && /connection: OK, 0 project/.test(fresh.text), fresh.text);
  const freshList = await second.callAs("overleaf_list_projects", {});
  check("new user with no projects: list succeeds", freshList.ok, freshList.text);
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

// ---------- Zotero sync against a mock Zotero API (never the real one) ----------
async function zoteroE2E(projectId: string) {
  // Does stock CE index \cite keys from project .bib files in the browser? Look for the
  // client-side references indexer in the shipped frontend bundle.
  const bundle = await $`docker compose exec -T sharelatex sh -c ${"grep -rlE 'references:keys:updated' /overleaf/services/web/public/js | head -5; echo ---; grep -rlE '/references/indexAll' /overleaf/services/web/public/js | head -5; echo ---; ls /overleaf/services/web/public/js | grep -iE 'reference' | head -5"}`.cwd(ROOT).nothrow().text();
  const [keysEvent, indexAll, worker] = bundle.split("---").map((p) => p.trim());
  console.log(`INFO  CE frontend bundle: references:keys:updated in [${keysEvent?.replace(/\n/g, ", ")}]; indexAll in [${indexAll?.replace(/\n/g, ", ")}]; reference chunks [${worker?.replace(/\n/g, ", ")}]`);
  check("CE frontend re-indexes \\cite keys from .bib files (references:keys:updated handler)", Boolean(keysEvent) && Boolean(indexAll), bundle);

  const mock = new MockZotero("E2eMockZoteroKey00000000");
  mock.upsert(
    { key: "ITEM0001", title: "Attention is all you need", creators: [{ lastName: "Vaswani" }], date: "2017", extra: "Citation Key: vaswani2017attention", collections: ["COLL0001"] },
    { key: "ITEM0002", title: "The Art of Computer Programming", creators: [{ lastName: "Knuth" }], date: "1968", itemType: "book" },
  );
  await mock.listen(Number(new URL(env.ZOTERO_API_BASE).port || 80), "0.0.0.0");
  try {
    let z = await call("zotero_link", { apiKey: mock.apiKey, projectId });
    check("zotero_link links the project", z.ok && z.text.includes("2 items"), z.text);
    z = await call("overleaf_read_file", { filePath: "zotero.bib", projectId });
    check("zotero.bib written with header and BBT key", z.ok && z.text.startsWith("% Managed by Zotero sync") && z.text.includes("@article{vaswani2017attention,") && /@book\{knuth_/.test(z.text), z.text);

    mock.upsert({ key: "ITEM0003", title: "Generative adversarial nets", creators: [{ lastName: "Goodfellow" }], date: "2014", extra: "Citation Key: goodfellow2014" });
    mock.remove("ITEM0002");
    z = await call("zotero_sync_now", { projectId });
    check("zotero_sync_now picks up the new library version", z.ok && z.text.includes("file updated"), z.text);
    z = await call("overleaf_read_file", { filePath: "zotero.bib", projectId });
    check("zotero.bib updated (added + deleted)", z.ok && z.text.includes("goodfellow2014,") && !z.text.includes("knuth_"), z.text);
    const before = mock.requests.length;
    z = await call("zotero_sync_now", { projectId });
    check("unchanged library: one 304, no write", z.ok && z.text.includes("file unchanged") && mock.requests.length > before && mock.requests.slice(before).every((q) => q.status === 304), `${z.text} ${JSON.stringify(mock.requests.slice(before))}`);

    const cli = await $`bun run zotero:status --json`.cwd(ROOT).nothrow().text();
    check("bun run zotero:status --json", cli.includes(`"projectId": "${projectId}"`) && cli.includes('"ok": true'), cli);
    const cliSync = await $`bun run zotero:sync --project ${projectId} --json`.cwd(ROOT).nothrow().text();
    check("bun run zotero:sync --json", cliSync.includes('"ok": true') && cliSync.includes('"mode": "unchanged"'), cliSync);

    // Extension HTTP API with the admin's own Overleaf session cookie.
    const jar = new Map<string, string>();
    const cookie = () => [...jar].map(([k, v]) => `${k}=${v}`).join("; ");
    const take = (res: Response) => {
      for (const c of res.headers.getSetCookie()) {
        const [pair] = c.split(";");
        jar.set(pair.slice(0, pair.indexOf("=")), pair.slice(pair.indexOf("=") + 1));
      }
    };
    const loginPage = await insecure(`${base}/login`, { redirect: "manual" });
    take(loginPage);
    const csrf = /ol-csrfToken" content="([^"]+)"/.exec(await loginPage.text())?.[1] ?? "";
    const login = await insecure(`${base}/login`, {
      method: "POST",
      redirect: "manual",
      headers: { cookie: cookie(), "content-type": "application/json", "x-csrf-token": csrf },
      body: JSON.stringify({ email: env.OVERLEAF_EMAIL, password: env.OVERLEAF_PASSWORD, _csrf: csrf }),
    });
    take(login);
    const H = { cookie: cookie(), "x-requested-with": "overleaf-zotero", origin: base };
    const api = async (path: string, init: RequestInit = {}) => {
      const res = await insecure(`${base}/mcp/zotero/${path}`, init);
      return { status: res.status, body: (await res.json().catch(() => ({}))) as Record<string, any> };
    };
    let a = await api(`status?projectId=${projectId}`, { headers: { "x-requested-with": "overleaf-zotero", origin: base } });
    check("extension API: no session -> 401", a.status === 401 && a.body.error === "not signed in", JSON.stringify(a));
    a = await api(`status?projectId=${projectId}`, { headers: { ...H, "x-requested-with": "" } });
    check("extension API: no X-Requested-With -> 403", a.status === 403, JSON.stringify(a));
    a = await api(`status?projectId=${projectId}`, { headers: H });
    check("extension API: status", a.status === 200 && a.body.linked === true && a.body.file === "zotero.bib" && a.body.items === 2, JSON.stringify(a));
    a = await api(`search?projectId=${projectId}&q=goodfellow&limit=20`, { headers: H });
    check("extension API: search", a.status === 200 && a.body.results?.[0]?.key === "goodfellow2014" && a.body.results[0].inBib === true, JSON.stringify(a));
    a = await api("cite", { method: "POST", headers: { ...H, "content-type": "application/json" }, body: JSON.stringify({ projectId, key: "vaswani2017attention" }) });
    check("extension API: cite", a.status === 200 && a.body.key === "vaswani2017attention" && a.body.added === false, JSON.stringify(a));

    z = await call("zotero_unlink", { projectId });
    check("zotero_unlink", z.ok, z.text);
    a = await api(`search?projectId=${projectId}&q=x`, { headers: H });
    check("extension API: unlinked -> 404 project not linked", a.status === 404 && a.body.error === "project not linked", JSON.stringify(a));
  } finally {
    mock.close();
  }
}

console.log(failed ? `\n${failed} failed` : "\nall passed");
process.exit(failed ? 1 : 0);
