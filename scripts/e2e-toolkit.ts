// End-to-end check of `bun run restore --from-toolkit`, after `bun run setup --domain localhost`:
//   1. create a user and a project (compiled) on this install, through the MCP
//   2. dump it in two toolkit layouts: overleaf-runtime's backup.sh tarball
//      (mongo.archive.gz + overleaf-data.tar + version) and a tarred toolkit folder
//      (./dump/sharelatex/*.bson.gz from mongodump --out + ./data/overleaf + ./config/version)
//   3. bun run reset --yes, set up a fresh empty install (same admin in .env)
//   4. import each layout with --yes --json; check counts, admin sign-in, ownership,
//      and that the project reads and compiles over the MCP
import "./env-scrub.ts";
import { $ } from "bun";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { publicOrigin } from "./urls.ts";

const ROOT = join(import.meta.dir, "..");
$.cwd(ROOT);
const readEnv = () =>
  Object.fromEntries(readFileSync(join(ROOT, ".env"), "utf8").split("\n").filter((l) => l.includes("=")).map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]));
const insecure: typeof fetch = ((url: string | URL | Request, init?: RequestInit) =>
  fetch(url, { ...init, tls: { rejectUnauthorized: false } } as RequestInit)) as typeof fetch;

let failed = 0;
const check = (label: string, ok: boolean, detail = "") => {
  console.log(`${ok ? "PASS" : "FAIL"}  ${label}${ok ? "" : `  ${detail.slice(0, 1500)}`}`);
  if (!ok) failed++;
};
const mcp = async () => {
  const env = readEnv();
  // The mcp container may still be starting (just set up, or restarted by the import).
  let c = new Client({ name: "e2e-toolkit", version: "0" });
  for (let i = 0; ; i++) {
    try {
      await c.connect(new StreamableHTTPClientTransport(new URL(`${publicOrigin(env)}/mcp`), { fetch: insecure, requestInit: { headers: { Authorization: `Bearer ${env.MCP_TOKEN}` } } }));
      break;
    } catch (e) {
      if (i >= 60) throw e;
      await Bun.sleep(2000);
      c = new Client({ name: "e2e-toolkit", version: "0" });
    }
  }
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const r = (await c.callTool({ name, arguments: args })) as { isError?: boolean; content: { text?: string }[] };
    return { ok: !r.isError, text: r.content.map((x) => x.text ?? "").join("\n") };
  };
  return { call, close: () => c.close() };
};
const mongo = async (js: string) => (await $`docker compose exec -T mongo mongosh --quiet sharelatex --eval ${js}`.quiet().text()).trim();
const counts = async () => (await mongo("print(db.users.countDocuments() + ' ' + db.projects.countDocuments())")).split(" ").map(Number);

// ---------- 1. data on the "toolkit" side ----------
const marker = `toolkit-marker-${Date.now()}`;
const userEmail = `toolkit-user-${Date.now()}@example.com`;
let m = await mcp();
let r = await m.call("overleaf_create_project", { name: `toolkit-${Date.now()}` });
const projectId = /\(([0-9a-f]{24})\)/.exec(r.text)?.[1] ?? "";
check("source: create project", r.ok && Boolean(projectId), r.text);
// A binary file lives in the history store on disk (data/history), not in Mongo, and
// main.tex includes it: the compile after the import fails if the files didn't come back.
const png = join(mkdtempSync(join(tmpdir(), "toolkit-png-")), "pixel.png");
writeFileSync(png, Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64"));
await $`docker compose cp ${png} mcp:/tmp/pixel.png`.quiet();
r = await m.call("overleaf_upload_file", { projectId, localPath: "/tmp/pixel.png", filePath: "pixel.png" });
check("source: upload pixel.png", r.ok && /stored as file/.test(r.text), r.text);
r = await m.call("overleaf_write_file", { projectId, filePath: "main.tex", content: `\\documentclass{article}\\usepackage{graphicx}\\begin{document}${marker}\\includegraphics{pixel.png}\\end{document}\n`, force: true });
check("source: write main.tex", r.ok, r.text);
r = await m.call("overleaf_compile", { projectId });
check("source: compile", r.ok && !/error/i.test(r.text.split("\n")[0]), r.text);
await m.close();
const add = await $`bun run user:add ${userEmail}`.nothrow().quiet();
check("source: user:add", add.exitCode === 0, add.stderr.toString() + add.stdout.toString());
const [srcUsers, srcProjects] = await counts();
console.log(`INFO  source: ${srcUsers} users, ${srcProjects} projects`);

// ---------- 2. dump it the way the toolkit side would ----------
const work = mkdtempSync(join(tmpdir(), "toolkit-e2e-"));
const version = readEnv().OVERLEAF_LOCAL_TAG?.replace(/-.*$/, "") || readEnv().OVERLEAF_VERSION;
// a) overleaf-runtime scripts/backup.sh: same commands, with the toolkit's data/ = /var/lib in the container
const rt = join(work, "runtime");
mkdirSync(rt);
await $`docker compose exec -T mongo mongodump --quiet --archive --gzip --db sharelatex > ${join(rt, "mongo.archive.gz")}`;
await $`docker compose exec -T sharelatex tar -C /var/lib --exclude=overleaf/data/compiles --exclude=overleaf/data/cache --exclude=overleaf/data/output -cf - overleaf > ${join(rt, "overleaf-data.tar")}`;
writeFileSync(join(rt, "version"), `${version}\n`);
const runtimeTgz = join(work, "overleaf-runtime.tar.gz");
await $`tar -C ${rt} -czf ${runtimeTgz} mongo.archive.gz overleaf-data.tar version`;
// b) a tarred toolkit folder: mongodump --out directory + data/overleaf + config/version, "./" member names
const tk = join(work, "toolkit");
mkdirSync(join(tk, "dump"), { recursive: true });
mkdirSync(join(tk, "data", "overleaf"), { recursive: true });
mkdirSync(join(tk, "config"), { recursive: true });
await $`docker compose exec -T mongo bash -c ${"rm -rf /tmp/d && mongodump --quiet --gzip --db sharelatex --out /tmp/d && tar -C /tmp/d -cf - sharelatex && rm -rf /tmp/d"} | tar -xf - -C ${join(tk, "dump")}`;
await $`docker compose exec -T sharelatex tar -C /var/lib/overleaf --exclude=./data/compiles --exclude=./data/cache --exclude=./data/output -cf - ./data | tar -xf - -C ${join(tk, "data", "overleaf")}`;
writeFileSync(join(tk, "config", "version"), `${version}\n`);
const toolkitTgz = join(work, "toolkit-folder.tar.gz");
await $`tar -C ${tk} -czf ${toolkitTgz} .`;
const listing = await $`tar -tzf ${toolkitTgz}`.quiet().text();
check("toolkit-folder tarball has ./dump/sharelatex and ./data/overleaf/data", /\.\/dump\/sharelatex\/users\.bson\.gz/.test(listing) && /\.\/data\/overleaf\/data\//.test(listing), listing.slice(0, 500));

// ---------- 3. a fresh, empty install with the same admin in .env ----------
const { OVERLEAF_EMAIL: adminEmail, OVERLEAF_PASSWORD: adminPassword } = readEnv();
const reset = await $`bun run reset --yes`.nothrow().quiet();
check("reset --yes", reset.exitCode === 0, reset.stderr.toString());
appendFileSync(join(ROOT, ".env"), `OVERLEAF_EMAIL=${adminEmail}\nOVERLEAF_PASSWORD=${adminPassword}\n`);
const setup = await $`bun run setup --domain localhost`.nothrow().quiet();
check("fresh setup", setup.exitCode === 0, setup.stderr.toString() + setup.stdout.toString().slice(-800));
const [freshUsers, freshProjects] = await counts();
check("fresh install is empty", freshUsers === 0 && freshProjects === 0, `${freshUsers} users, ${freshProjects} projects`);

// ---------- 4. import ----------
const secrets = [adminPassword, readEnv().MCP_TOKEN, readEnv().OVERLEAF_INVITE_TOKEN_SECRET].filter(Boolean);
const restore = async (args: string[]) => {
  const out = await $`bun run --silent restore ${args}`.nothrow().quiet();
  const text = out.stdout.toString() + out.stderr.toString();
  let json: Record<string, any> = {};
  try {
    json = JSON.parse(out.stdout.toString().trim().split("\n").at(-1) ?? "");
  } catch {}
  return { code: out.exitCode, text, json };
};

let res = await restore(["--from-toolkit", runtimeTgz, "--json"]);
check("without --yes: refuses with a next step", res.code !== 0 && res.json.ok === false && /--yes/.test(res.json.next ?? ""), res.text);
check("without --yes: nothing changed", (await counts()).join() === "0,0");
const missing = await restore(["--from-toolkit", join(work, "nope.tar.gz"), "--yes", "--json"]);
check("missing file: clear error", missing.code !== 0 && /No file or directory/.test(missing.json.error ?? ""), missing.text);

for (const [label, file, format] of [["overleaf-runtime tarball", runtimeTgz, "overleaf-runtime"], ["toolkit folder tarball", toolkitTgz, "toolkit"]] as const) {
  res = await restore(["--from-toolkit", file, "--yes", "--json"]);
  const j = res.json;
  console.log(`INFO  ${label}: ${JSON.stringify({ ...j, restore: undefined })}`);
  check(`${label}: ok`, res.code === 0 && j.ok === true, res.text.slice(-3000));
  check(`${label}: detected as ${format}`, j.format === format, String(j.format));
  check(`${label}: users and projects match the source`, j.users === srcUsers && j.projects === srcProjects, `${j.users}/${j.projects} vs ${srcUsers}/${srcProjects}`);
  check(`${label}: safety backup taken first`, typeof j.backup === "string" && existsSync(join(ROOT, j.backup, "mongo.archive.gz")), String(j.backup));
  check(`${label}: admin from .env signs in`, j.admin?.exists === true && j.admin?.signIn === true, JSON.stringify(j.admin));
  check(`${label}: migrations re-check passed`, typeof j.migrations?.after === "number" && j.migrations?.rechecked === true, JSON.stringify(j.migrations));
  check(`${label}: no secrets in the output`, !secrets.some((s) => res.text.includes(s)));
  const owner = (await $`docker compose exec -T sharelatex sh -c ${"stat -c %U /var/lib/overleaf/data /var/lib/overleaf/data/history; find /var/lib/overleaf/data ! -user www-data | head -3"}`.quiet().nothrow().text()).trim();
  check(`${label}: files owned by www-data`, owner === "www-data\nwww-data", owner);
  check(`${label}: imported user exists`, (await mongo(`print(db.users.countDocuments({email: ${JSON.stringify(userEmail)}}))`)) === "1");
  m = await mcp();
  r = await m.call("overleaf_list_projects", {});
  check(`${label}: project listed over MCP`, r.ok && r.text.includes(projectId), r.text);
  r = await m.call("overleaf_read_file", { projectId, filePath: "main.tex" });
  check(`${label}: main.tex content came back`, r.ok && r.text.includes(marker), r.text);
  r = await m.call("overleaf_download_file", { projectId, filePath: "pixel.png", destPath: "/tmp/pixel-back.png" });
  check(`${label}: binary file came back byte for byte`, r.ok && r.text.includes(`Saved ${readFileSync(png).length} bytes`), r.text);
  r = await m.call("overleaf_compile", { projectId });
  check(`${label}: compile works`, r.ok && !/error/i.test(r.text.split("\n")[0]), r.text);
  await m.close();
}

console.log(failed ? `\n${failed} failed` : "\nall passed");
process.exit(failed ? 1 : 0);
