// bun run doctor [--json]: non-interactive health check of this install.
// Every check is {name, ok, detail, fix}; `fix` is the exact command to run next
// (null when there is nothing to do). Exit code 1 when any check fails.
// Never prints secrets: only whether they are set.
import { $ } from "bun";
import { lookup } from "node:dns/promises";
import { existsSync, readdirSync, statSync } from "node:fs";
import { createServer } from "node:net";
import { isAbsolute, join } from "node:path";
import { localOrigin, publicOrigin } from "./urls.ts";

export interface Check {
  name: string;
  ok: boolean;
  detail: string;
  fix: string | null;
  /** ok, but worth a look (e.g. backups off). */
  warn?: boolean;
  /** Not run because an earlier check failed; `fix` is that check's fix. */
  skipped?: boolean;
}

type Env = Record<string, string>;

const SETUP = (env: Env) => (env.OVERLEAF_DOMAIN ? `bun run setup --domain ${env.OVERLEAF_DOMAIN}` : "bun run setup");
const STAMP = /^(\d{4})-(\d{2})-(\d{2})T(\d{2})(\d{2})(\d{2})?Z$/;

/** Keys every install needs, plus the hosted ones. Values are never echoed. */
export function envCheck(env: Env, exists: boolean): Check {
  if (!exists) return { name: "env", ok: false, detail: "no .env (nothing set up yet)", fix: "bun run setup" };
  const need = ["OVERLEAF_INVITE_TOKEN_SECRET", "OVERLEAF_PORT", "OVERLEAF_SITE_URL", "OVERLEAF_VERSION", "MCP_TOKEN", "ZOTERO_SECRET", "OVERLEAF_EMAIL", "OVERLEAF_PASSWORD"];
  const missing = need.filter((k) => !env[k]);
  if (missing.length) return { name: "env", ok: false, detail: `.env is missing ${missing.join(", ")}`, fix: SETUP(env) };
  return { name: "env", ok: true, detail: `.env has all required keys (${env.OVERLEAF_DOMAIN ? `hosted: ${env.OVERLEAF_DOMAIN}` : "local"})`, fix: null };
}

/** Hosted: OVERLEAF_SITE_URL must be the public origin (domain + HTTPS port). */
export function siteUrlCheck(env: Env): Check {
  const want = env.OVERLEAF_DOMAIN ? publicOrigin(env) : null;
  if (want && env.OVERLEAF_SITE_URL !== want) {
    return { name: "site-url", ok: false, detail: `OVERLEAF_SITE_URL is ${env.OVERLEAF_SITE_URL || "unset"}, expected ${want}`, fix: SETUP(env) };
  }
  const profiles = (env.COMPOSE_PROFILES ?? "").split(",");
  if (want && !profiles.includes("hosted")) return { name: "site-url", ok: false, detail: "OVERLEAF_DOMAIN is set but COMPOSE_PROFILES lacks hosted", fix: SETUP(env) };
  return { name: "site-url", ok: true, detail: env.OVERLEAF_SITE_URL ?? localOrigin(env), fix: null };
}

/** One field of the first object in `docker inspect` / `docker image inspect` JSON output. */
export function inspectField(json: string, field: string): any {
  try {
    const v = JSON.parse(json);
    return (Array.isArray(v) ? v[0] : v)?.[field];
  } catch {
    return undefined;
  }
}

/** Backup stamp (2026-01-01T000000Z) -> epoch ms. */
export function stampTime(stamp: string): number | null {
  const m = STAMP.exec(stamp);
  return m ? Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +(m[6] ?? 0)) : null;
}

/** "6h" -> ms. */
export function intervalMs(v: string | undefined): number {
  const m = /^(\d+)([smhd])$/.exec(v ?? "6h");
  if (!m) return 6 * 3600_000;
  return +m[1] * { s: 1000, m: 60_000, h: 3600_000, d: 86_400_000 }[m[2] as "s" | "m" | "h" | "d"];
}

/** Can we bind it? "free", "in use", or "unknown" (e.g. needs root to test). */
async function portState(port: number, host: string): Promise<"free" | "in use" | "unknown"> {
  return new Promise((resolve) => {
    const s = createServer();
    s.once("error", (e: NodeJS.ErrnoException) => resolve(e.code === "EADDRINUSE" ? "in use" : "unknown"));
    s.listen({ port, host, exclusive: true }, () => s.close(() => resolve("free")));
  });
}

async function timed<T>(p: Promise<T>, ms: number): Promise<T | "timeout"> {
  return Promise.race([p, Bun.sleep(ms).then(() => "timeout" as const)]);
}

async function get(url: string, opts: { insecure?: boolean; method?: string } = {}): Promise<{ status: number; headers: Headers; text: string } | { error: string }> {
  try {
    const res = await fetch(url, {
      method: opts.method ?? "GET",
      redirect: "manual",
      signal: AbortSignal.timeout(10_000),
      ...(opts.insecure ? { tls: { rejectUnauthorized: false } } : {}),
    } as RequestInit);
    return { status: res.status, headers: res.headers, text: await res.text() };
  } catch (e) {
    return { error: e instanceof Error ? e.message : String(e) };
  }
}

/** Needed ports must be ours (published by this stack) or free. Before setup
 * (no .env) it also checks 443/80, which a hosted setup would need. */
export async function portsCheck(env: Env, published: Set<number>, hosted: boolean): Promise<Check> {
  const domain = env.OVERLEAF_DOMAIN ?? "<domain>";
  const localPort = Number(env.OVERLEAF_PORT || 8600);
  const httpsPort = Number(env.OVERLEAF_HTTPS_PORT || 443);
  const httpPort = Number(env.OVERLEAF_HTTP_PORT || 80);
  const need: { port: number; host: string; what: string; fix: string }[] = [
    { port: localPort, host: "127.0.0.1", what: "Overleaf (OVERLEAF_PORT)", fix: `bun run setup --port ${localPort === 8600 ? 8601 : localPort + 1}` },
  ];
  if (hosted) {
    need.push(
      { port: httpsPort, host: "0.0.0.0", what: "HTTPS (Caddy)", fix: `bun run setup --domain ${domain} --https-port ${httpsPort === 443 ? 8443 : httpsPort + 1}` },
      { port: httpPort, host: "0.0.0.0", what: "HTTP (Caddy)", fix: `bun run setup --domain ${domain} --http-port ${httpPort === 80 ? 8080 : httpPort + 1}` },
    );
  }
  const conflicts: typeof need = [];
  const notes: string[] = [];
  for (const n of need) {
    if (published.has(n.port)) {
      notes.push(`${n.port} ours`);
      continue;
    }
    const st = await portState(n.port, n.host);
    if (st === "in use") conflicts.push(n);
    else notes.push(`${n.port} ${st === "free" ? "free" : "not testable without root"}`);
  }
  if (!conflicts.length) return { name: "ports", ok: true, detail: notes.join(", "), fix: null };
  return {
    name: "ports",
    ok: false,
    detail:
      conflicts.map((c) => `${c.port} (${c.what}) is taken by another process`).join("; ") +
      (conflicts.some((c) => c.port === 443) && process.platform === "darwin" ? " (on macOS this is often Tailscale)" : ""),
    fix: conflicts[0]!.fix,
  };
}

interface PsRow {
  Service: string;
  State: string;
  Health?: string;
  Image?: string;
  Publishers?: { PublishedPort?: number; TargetPort?: number }[] | null;
}

export async function runChecks(ROOT: string, readEnv: () => Env): Promise<Check[]> {
  const checks: Check[] = [];
  const add = (c: Check) => (checks.push(c), c);
  const skip = (name: string, why: string, fix: string | null) => add({ name, ok: false, skipped: true, detail: `skipped: ${why}`, fix });
  const env = readEnv();
  const hosted = Boolean(env.OVERLEAF_DOMAIN);

  // ---- docker ----
  const dockerBin = Bun.which("docker");
  const docker = add(
    dockerBin
      ? { name: "docker", ok: true, detail: dockerBin, fix: null }
      : { name: "docker", ok: false, detail: "docker is not on PATH", fix: "install Docker (Docker Desktop, Colima or Docker Engine with Compose v2), then: bun run doctor" },
  );
  let daemon = false;
  if (docker.ok) {
    const info = await $`docker info --format ${"{{.ServerVersion}}"}`.quiet().nothrow();
    const compose = await $`docker compose version --short`.quiet().nothrow();
    daemon = info.exitCode === 0 && compose.exitCode === 0;
    add(
      info.exitCode !== 0
        ? { name: "docker-running", ok: false, detail: info.stderr.toString().trim().split("\n")[0] || "docker daemon not reachable", fix: "start Docker (Docker Desktop, or: colima start), then: bun run doctor" }
        : compose.exitCode !== 0
          ? { name: "docker-running", ok: false, detail: "docker compose (v2) is missing", fix: "install the Docker Compose v2 plugin, then: bun run doctor" }
          : { name: "docker-running", ok: true, detail: `engine ${info.stdout.toString().trim()}, compose ${compose.stdout.toString().trim()}`, fix: null },
    );
  } else skip("docker-running", "docker not installed", docker.fix);

  // ---- .env ----
  const envOk = add(envCheck(env, existsSync(join(ROOT, ".env")))).ok;
  if (envOk) add(siteUrlCheck(env));
  if (!existsSync(join(ROOT, "mcp-client/node_modules"))) {
    add({ name: "mcp-deps", ok: false, detail: "mcp-client dependencies are not installed (the local stdio MCP needs them)", fix: "bun install --cwd mcp-client --frozen-lockfile" });
  } else add({ name: "mcp-deps", ok: true, detail: "mcp-client/node_modules present", fix: null });

  if (!daemon || !envOk) {
    const why = !daemon ? "docker not running" : ".env incomplete";
    const fix = !daemon ? (checks.find((c) => c.name === "docker-running" || c.name === "docker")?.fix ?? null) : SETUP(env);
    for (const n of ["containers", "image"]) skip(n, why, fix);
    // Port conflicts are worth knowing before setup: 443/80 too, in case it goes hosted.
    add(await portsCheck(env, new Set(), hosted || !envOk));
    for (const n of ["web", "mcp", ...(hosted ? ["tls"] : []), "backups", "zotero"]) skip(n, why, fix);
    return checks;
  }

  // ---- containers ----
  const psOut = await $`docker compose ps --all --format json`.cwd(ROOT).quiet().nothrow();
  const rows: PsRow[] = psOut.stdout
    .toString()
    .trim()
    .split("\n")
    .filter(Boolean)
    .flatMap((l) => {
      try {
        const v = JSON.parse(l);
        return Array.isArray(v) ? v : [v];
      } catch {
        return [];
      }
    });
  const profiles = (env.COMPOSE_PROFILES ?? "").split(",").map((s) => s.trim());
  const want = ["sharelatex", "mongo", "redis", ...(hosted ? ["mcp", "caddy"] : []), ...(profiles.includes("backup") ? ["backup"] : [])];
  const bad = want.filter((s) => {
    const r = rows.find((x) => x.Service === s);
    return !r || r.State !== "running" || r.Health === "unhealthy";
  });
  const starting = want.filter((s) => rows.find((x) => x.Service === s)?.Health === "starting");
  add(
    bad.length
      ? { name: "containers", ok: false, detail: `not running or unhealthy: ${bad.map((s) => `${s} (${rows.find((x) => x.Service === s)?.State ?? "missing"})`).join(", ")}`, fix: "bun run up" }
      : { name: "containers", ok: true, detail: `running: ${want.join(", ")}${starting.length ? ` (still starting: ${starting.join(", ")})` : ""}`, fix: null },
  );

  // ---- image: pulled from the registry vs built here ----
  const cfg = await $`docker compose config --format json`.cwd(ROOT).quiet().nothrow();
  let image = "";
  try {
    image = JSON.parse(cfg.stdout.toString()).services?.sharelatex?.image ?? "";
  } catch {}
  const custom = env.TEXLIVE_PACKAGES || env.TEXLIVE_SCHEME || env.OVERLEAF_IMAGE;
  if (!image) add({ name: "image", ok: false, detail: `docker compose config failed: ${cfg.stderr.toString().trim().split("\n")[0]}`, fix: SETUP(env) });
  else {
    // Prefer the image the running container was started from; fall back to the tag.
    // Plain `inspect` JSON, no --format: a template with a space would be split
    // into two arguments by Bun's shell.
    const cid = (await $`docker compose ps -q sharelatex`.cwd(ROOT).quiet().nothrow()).stdout.toString().trim();
    const ref = (cid && inspectField((await $`docker inspect ${cid}`.quiet().nothrow()).stdout.toString(), "Image")) || image;
    const insp = await $`docker image inspect ${ref}`.quiet().nothrow();
    if (insp.exitCode !== 0) add({ name: "image", ok: false, detail: `${image} is not present locally (${insp.stderr.toString().trim().split("\n")[0]})`, fix: "bun run up" });
    else {
      const pulled = (inspectField(insp.stdout.toString(), "RepoDigests") as string[] | undefined)?.length ? true : false;
      add({
        name: "image",
        ok: true,
        detail: `${image} (${pulled ? "pulled from the registry" : "built locally"}${custom ? "; custom TeX Live/base image in .env, so bun run up builds it" : ""})`,
        fix: null,
      });
    }
  }

  const published = new Set(rows.flatMap((r) => (r.Publishers ?? []).map((p) => p.PublishedPort ?? 0)).filter(Boolean));
  add(await portsCheck(env, published, hosted));

  // ---- web ----
  const web = await get(`${localOrigin(env)}/login`);
  const webOk = "status" in web && web.status === 200;
  add(webOk ? { name: "web", ok: true, detail: `${localOrigin(env)}/login 200`, fix: null } : { name: "web", ok: false, detail: `${localOrigin(env)}/login: ${"status" in web ? `HTTP ${web.status}` : web.error}`, fix: bad.length ? "bun run up" : "bun run logs sharelatex" });

  // ---- MCP ----
  if (hosted) {
    const h = await $`docker compose exec -T mcp bun -e ${"fetch('http://127.0.0.1:8765/healthz').then(async (r) => console.log(r.status, await r.text()), (e) => console.log(String(e)))"}`.cwd(ROOT).quiet().nothrow();
    const out = h.stdout.toString().trim();
    add(out.startsWith("200") ? { name: "mcp", ok: true, detail: `mcp /healthz ${out}`, fix: null } : { name: "mcp", ok: false, detail: `mcp /healthz: ${out || h.stderr.toString().trim().split("\n")[0] || "no answer"}`, fix: "bun run up" });
  } else {
    const ok = existsSync(join(ROOT, ".mcp.json")) && existsSync(join(ROOT, "mcp-client/node_modules"));
    add(ok ? { name: "mcp", ok: true, detail: "local stdio server via .mcp.json (Claude Code in this folder); details: bun run mcp:config", fix: null } : { name: "mcp", ok: false, detail: ".mcp.json or mcp-client dependencies missing", fix: "bun install --cwd mcp-client --frozen-lockfile" });
  }

  // ---- TLS / domain (hosted) ----
  if (hosted) {
    const origin = publicOrigin(env);
    const domain = env.OVERLEAF_DOMAIN!;
    const internal = domain === "localhost" || domain.endsWith(".localhost") || domain.endsWith(".internal") || domain.endsWith(".home") || domain.endsWith(".lan") || domain.endsWith(".ts.net");
    const dns = await timed(lookup(domain).then((a) => a.address, (e) => `error: ${e.code ?? e.message}`), 5000);
    const strict = await get(`${origin}/login`);
    const loose = "status" in strict ? strict : await get(`${origin}/login`, { insecure: true });
    const mcp401 = await get(`${origin}/mcp`, { insecure: true, method: "POST" });
    const meta = await get(`${origin}/.well-known/oauth-authorization-server`, { insecure: true });
    const problems: string[] = [];
    if (typeof dns === "string" && dns.startsWith("error")) problems.push(`${domain} does not resolve (${dns})`);
    if (!("status" in loose) || loose.status !== 200) problems.push(`${origin}/login: ${"status" in loose ? `HTTP ${loose.status}` : loose.error}`);
    else if (!("status" in strict) && !internal) problems.push(`certificate not trusted for ${domain} (${strict.error}); Let's Encrypt needs DNS pointing here and the public 80/443 reaching Caddy`);
    if (!("status" in mcp401) || mcp401.status !== 401) problems.push(`${origin}/mcp without a token: ${"status" in mcp401 ? `HTTP ${mcp401.status}` : mcp401.error} (want 401)`);
    if (!("status" in meta) || !meta.text.includes("authorization_endpoint")) problems.push(`${origin}/.well-known/oauth-authorization-server is not OAuth metadata`);
    add(
      problems.length
        ? { name: "tls", ok: false, detail: problems.join("; "), fix: "bun run logs caddy" }
        : { name: "tls", ok: true, detail: `${origin}: /login 200, /mcp 401, OAuth metadata ok${"status" in strict ? ", certificate trusted" : ", certificate from Caddy's local CA (expected for this name)"}`, fix: null },
    );
  }

  // ---- backups ----
  if (profiles.includes("backup")) {
    const dirSetting = env.BACKUP_DIR || "./backups/scheduled";
    const dir = isAbsolute(dirSetting) ? dirSetting : join(ROOT, dirSetting);
    const stamps = existsSync(dir) ? readdirSync(dir).filter((n) => STAMP.test(n) && existsSync(join(dir, n, "mongo.archive.gz"))).sort() : [];
    const newest = stamps.at(-1);
    const age = newest ? Date.now() - (stampTime(newest) ?? statSync(join(dir, newest)).mtimeMs) : Infinity;
    const limit = 2 * intervalMs(env.BACKUP_INTERVAL) + 3600_000;
    const running = rows.find((r) => r.Service === "backup")?.State === "running";
    add(
      !running
        ? { name: "backups", ok: false, detail: "scheduled backups are on but the backup container is not running", fix: "bun run backup:schedule --json" }
        : age > limit
          ? { name: "backups", ok: false, detail: newest ? `newest backup ${newest} is older than 2x BACKUP_INTERVAL (${env.BACKUP_INTERVAL ?? "6h"})` : "no scheduled backup written yet", fix: "bun run backup:now --json" }
          : { name: "backups", ok: true, detail: `every ${env.BACKUP_INTERVAL ?? "6h"}, keep ${env.BACKUP_KEEP ?? "14"}, newest ${newest}${env.BACKUP_RCLONE_REMOTE ? `, remote ${env.BACKUP_RCLONE_REMOTE}` : ", no offsite remote"}`, fix: null },
    );
  } else {
    add({ name: "backups", ok: true, warn: true, detail: "scheduled backups are off", fix: "bun run backup:schedule --every 6h --keep 14 --json" });
  }

  // ---- Zotero links ----
  if (!webOk) skip("zotero", "Overleaf is not answering", "bun run up");
  else {
    const z = await timed($`bun scripts/cli.ts zotero:status --json`.cwd(ROOT).quiet().nothrow(), 60_000);
    if (z === "timeout") add({ name: "zotero", ok: false, detail: "zotero:status timed out", fix: hosted ? "bun run logs mcp" : "bun run zotero:status --json" });
    else {
      let parsed: { ok?: boolean; error?: string; links?: { projectName?: string; projectId: string; items?: number; lastError?: string }[] } = {};
      try {
        parsed = JSON.parse(z.stdout.toString());
      } catch {}
      const links = parsed.links ?? [];
      const broken = links.filter((l) => l.lastError);
      if (parsed.ok !== true) add({ name: "zotero", ok: false, detail: `zotero:status failed: ${parsed.error ?? (z.stderr.toString().trim().split("\n")[0] || "no JSON output")}`, fix: hosted ? "bun run logs mcp" : "bun run zotero:status --json" });
      else if (broken.length) {
        add({ name: "zotero", ok: false, detail: broken.map((l) => `${l.projectName ?? l.projectId}: ${l.lastError}`).join("; "), fix: "bun run zotero:sync --json" });
      } else add({ name: "zotero", ok: true, detail: links.length ? `${links.length} linked project(s): ${links.map((l) => `${l.projectName ?? l.projectId} (${l.items ?? 0} items)`).join(", ")}` : "no projects linked (optional)", fix: null });
    }
  }
  return checks;
}

export async function doctor(args: string[], { ROOT, readEnv }: { ROOT: string; readEnv: () => Env }) {
  const json = args.includes("--json");
  const checks = await runChecks(ROOT, readEnv);
  const failed = checks.filter((c) => !c.ok);
  const ok = failed.length === 0;
  if (json) console.log(JSON.stringify({ ok, failed: failed.map((c) => c.name), checks }, null, 2));
  else {
    for (const c of checks) {
      const tag = c.skipped ? "SKIP" : !c.ok ? "FAIL" : c.warn ? "WARN" : "ok  ";
      console.log(`${tag}  ${c.name.padEnd(15)} ${c.detail}`);
      if (c.fix && (!c.ok || c.warn) && !c.skipped) console.log(`      fix: ${c.fix}`);
    }
    const first = failed.find((c) => !c.skipped) ?? failed[0];
    console.log(ok ? "\nAll checks passed." : `\n${failed.length} check(s) failed. Start with: ${first?.fix}`);
  }
  process.exit(ok ? 0 : 1);
}
