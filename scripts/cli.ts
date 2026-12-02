// Every operation on this stack, behind `bun run <task>`. See README for the list.
import "./env-scrub.ts";
import { $ } from "bun";
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { emailConfigured, emailSetup, emailTest } from "./email.ts";
import { backupTasks, withProfile } from "./backup.ts";
import { currentVersion, jsonTask, sharelatexImage, upgrade } from "./upgrade.ts";
import { zoteroTasks } from "./zotero.ts";
import { doctor } from "./doctor.ts";
import { badPort, localOrigin, maskSecret, publicOrigin } from "./urls.ts";

const ROOT = join(import.meta.dir, "..");
process.chdir(ROOT);
const ENV = join(ROOT, ".env");
$.cwd(ROOT);

// ---------- .env ----------
function readEnv(): Record<string, string> {
  const out: Record<string, string> = {};
  if (!existsSync(ENV)) return out;
  for (const line of readFileSync(ENV, "utf8").split("\n")) {
    const m = /^([A-Z0-9_]+)=(.*)$/.exec(line.trim());
    if (m) out[m[1]] = m[2];
  }
  return out;
}
function setEnv(values: Record<string, string | undefined>): Record<string, string> {
  let text = existsSync(ENV) ? readFileSync(ENV, "utf8") : "";
  for (const [k, v] of Object.entries(values)) {
    const re = new RegExp(`^${k}=.*\\n?`, "m");
    text = text.replace(re, "");
    if (v !== undefined) text = text.replace(/\n*$/, "\n") + `${k}=${v}\n`;
  }
  writeFileSync(ENV, text.replace(/^\n+/, ""), { mode: 0o600 });
  return readEnv();
}
const secret = (n = 24) => randomBytes(n).toString("base64url");

function flag(args: string[], name: string): string | undefined {
  const i = args.indexOf(`--${name}`);
  if (i === -1) return undefined;
  const v = args[i + 1];
  if (!v || v.startsWith("--")) die(`--${name} needs a value`);
  return v;
}
function die(msg: string): never {
  console.error(msg);
  process.exit(1);
}

const localUrl = (env = readEnv()) => localOrigin(env);
const hosted = (env = readEnv()) => Boolean(env.OVERLEAF_DOMAIN);

// ---------- HTTP helpers for Overleaf's own forms ----------
class Jar {
  cookies = new Map<string, string>();
  take(res: Response) {
    for (const c of res.headers.getSetCookie()) {
      const [pair] = c.split(";");
      const i = pair.indexOf("=");
      this.cookies.set(pair.slice(0, i), pair.slice(i + 1));
    }
  }
  header() {
    return [...this.cookies].map(([k, v]) => `${k}=${v}`).join("; ");
  }
  async get(url: string) {
    const res = await fetch(url, { headers: { cookie: this.header() }, redirect: "manual" });
    this.take(res);
    return res;
  }
  async post(url: string, body: unknown, csrf: string) {
    const res = await fetch(url, {
      method: "POST",
      redirect: "manual",
      headers: { cookie: this.header(), "content-type": "application/json", "x-csrf-token": csrf },
      body: JSON.stringify(body),
    });
    this.take(res);
    return res;
  }
}
async function csrf(jar: Jar, url: string): Promise<string> {
  const html = await (await jar.get(url)).text();
  const m = /ol-csrfToken" content="([^"]+)"/.exec(html);
  if (!m) die(`No CSRF token at ${url}; is Overleaf up? (bun run status)`);
  return m[1];
}
async function adminSession(): Promise<{ jar: Jar; token: string; base: string }> {
  const env = readEnv();
  if (!env.OVERLEAF_EMAIL || !env.OVERLEAF_PASSWORD) die("No admin in .env yet. Run: bun run setup");
  const base = localUrl(env);
  const jar = new Jar();
  const token = await csrf(jar, `${base}/login`);
  const res = await jar.post(`${base}/login`, { email: env.OVERLEAF_EMAIL, password: env.OVERLEAF_PASSWORD, _csrf: token }, token);
  if (res.status >= 400) die(`Admin login failed (HTTP ${res.status}). Check OVERLEAF_EMAIL/OVERLEAF_PASSWORD in .env.`);
  return { jar, token: await csrf(jar, `${base}/project`), base };
}

// ---------- tasks ----------
async function waitReady() {
  const url = `${localUrl()}/status`;
  process.stdout.write("Waiting for Overleaf");
  for (let i = 0; i < 300; i++) {
    try {
      if ((await fetch(url)).ok) return console.log(` ready: ${localUrl()}`);
    } catch {}
    process.stdout.write(".");
    await Bun.sleep(2000);
  }
  die(" timed out. See: bun run logs");
}

async function up() {
  const env = readEnv();
  if (!env.OVERLEAF_INVITE_TOKEN_SECRET) die("No .env yet. Run: bun run setup");
  // .env files from before OVERLEAF_VERSION existed: pin them to what they run now.
  if (!env.OVERLEAF_VERSION) setEnv({ OVERLEAF_VERSION: currentVersion(env) });
  const custom = env.TEXLIVE_PACKAGES || env.TEXLIVE_SCHEME || env.OVERLEAF_IMAGE;
  if (custom) {
    console.log("Custom TeX Live or base image in .env: building the image locally (slow).");
    await $`docker compose build sharelatex`;
  } else {
    const img = await sharelatexImage();
    const pulled = await $`docker compose pull --quiet sharelatex`.nothrow();
    if (pulled.exitCode !== 0) {
      const have = await $`docker image inspect ${img}`.quiet().nothrow();
      if (have.exitCode === 0) console.log(`Could not pull ${img}; using the local copy.`);
      else {
        console.log(`Could not pull ${img} . Building locally (slow).`);
        await $`docker compose build sharelatex`;
      }
    }
  }
  await $`docker compose up -d --remove-orphans`;
  await waitReady();
}

async function createAdmin(email?: string) {
  const env = readEnv();
  if (env.OVERLEAF_EMAIL && env.OVERLEAF_PASSWORD) return console.log(`Admin: ${env.OVERLEAF_EMAIL} (password in .env)`);
  const base = localUrl(env);
  const jar = new Jar();
  const token = await csrf(jar, `${base}/launchpad`);
  const address = email ?? env.OVERLEAF_ADMIN_EMAIL ?? "admin@overleaf.example";
  const password = secret(18);
  const res = await jar.post(`${base}/launchpad/register_admin`, { email: address, password }, token);
  if (res.status !== 200) {
    die(`register_admin failed (HTTP ${res.status}). An admin exists already: put OVERLEAF_EMAIL and OVERLEAF_PASSWORD in .env, or bun run reset.`);
  }
  setEnv({ OVERLEAF_EMAIL: address, OVERLEAF_PASSWORD: password });
  console.log(`Admin created: ${address} (password in .env)`);
}

// The admin MCP token is printed in full only when asked for (mcp:config, mcp:token).
// Implicit printouts (setup, status) mask it under CI. In GitHub Actions every
// printout first registers the token with ::add-mask:: so the log redacts it.
function mcpConfig(args: string[] = [], { reveal = true } = {}) {
  const env = readEnv();
  const json = args.includes("--json");
  if (env.MCP_TOKEN && process.env.GITHUB_ACTIONS === "true") console.error(`::add-mask::${env.MCP_TOKEN}`); // stderr keeps --json stdout clean; the runner reads both
  if (hosted(env)) {
    const url = `${publicOrigin(env)}/mcp`;
    const token = reveal || !process.env.CI ? env.MCP_TOKEN : maskSecret(env.MCP_TOKEN);
    if (json) {
      return console.log(JSON.stringify({
        mode: "hosted",
        url,
        auth: "oauth",
        connector: { name: "Overleaf", url },
        claudeCode: `claude mcp add --transport http overleaf ${url}`,
        admin: {
          note: "acts as the Overleaf admin; for automation only",
          claudeCode: `claude mcp add --transport http overleaf-admin ${url} --header "Authorization: Bearer ${token}"`,
          connectorUrl: `${url}/${token}`,
          header: `Authorization: Bearer ${token}`,
        },
      }, null, 2));
    }
    console.log(`
MCP server: ${url}
Each person signs in with their own Overleaf account (OAuth). Nothing secret to hand out.

  Claude (claude.ai, Desktop, mobile) -> Settings -> Connectors -> Add custom connector:
    Name: Overleaf
    URL:  ${url}
    then Connect, and sign in with your Overleaf email and password

  Claude Code:
    claude mcp add --transport http overleaf ${url}
    then run /mcp in Claude Code and pick "Authenticate"

  Any other MCP client with OAuth support: streamable HTTP at ${url}

Admin / automation only (acts as the Overleaf admin; rotate with bun run mcp:token):
    claude mcp add --transport http overleaf-admin ${url} --header "Authorization: Bearer ${token}"
    or the URL ${url}/${token} (treat it as a password)
`);
  } else {
    const local = localUrl(env);
    const desktop = {
      mcpServers: { overleaf: { command: Bun.which("bun") ?? "bun", args: [join(ROOT, "mcp-client/src/index.ts")], env: { OVERLEAF_HOME_DIR: join(ROOT, ".session"), OVERLEAF_BASE_URL: local, OVERLEAF_EMAIL: env.OVERLEAF_EMAIL ?? "", OVERLEAF_PASSWORD: "<from .env>" } } },
    };
    if (json) {
      return console.log(JSON.stringify({ mode: "local", transport: "stdio", projectConfig: ".mcp.json", claudeDesktop: desktop, claudeCode: `claude mcp add overleaf --scope user -e OVERLEAF_HOME_DIR=${join(ROOT, ".session")} -e OVERLEAF_BASE_URL=${local} -- bun ${join(ROOT, "mcp-client/src/index.ts")}` }, null, 2));
    }
    console.log(`
MCP server (local, stdio)

  Claude Code in this folder: approve "overleaf" from .mcp.json. Anywhere else:
    claude mcp add overleaf --scope user -e OVERLEAF_HOME_DIR=${join(ROOT, ".session")} -e OVERLEAF_BASE_URL=${local} -- bun ${join(ROOT, "mcp-client/src/index.ts")}
    (run it from this folder once so it reads .env, or add -e OVERLEAF_EMAIL/-e OVERLEAF_PASSWORD)

  Claude Desktop (claude_desktop_config.json):
${JSON.stringify(desktop, null, 2).replace(/^/gm, "    ")}

  claude.ai connectors need a public HTTPS URL: host it with bun run setup --domain <your domain>.
`);
  }
}

async function setup(args: string[]) {
  const domain = flag(args, "domain");
  const email = flag(args, "email");
  const port = flag(args, "port");
  const httpsPort = flag(args, "https-port");
  const httpPort = flag(args, "http-port");
  const texlive = flag(args, "texlive");
  for (const [n, v] of [["port", port], ["https-port", httpsPort], ["http-port", httpPort]] as const) {
    const err = badPort(n, v);
    if (err) die(`${err}. Example: bun run setup --domain localhost --https-port 8443`);
  }
  if (texlive && !["lean", "full"].includes(texlive)) die(`--texlive must be lean or full, not ${texlive}. Example: bun run setup --texlive full`);
  const env = readEnv();
  const next: Record<string, string | undefined> = {
    OVERLEAF_INVITE_TOKEN_SECRET: env.OVERLEAF_INVITE_TOKEN_SECRET ?? secret(32),
    OVERLEAF_PORT: port ?? env.OVERLEAF_PORT ?? "8600",
    MCP_TOKEN: env.MCP_TOKEN ?? secret(32),
    ZOTERO_SECRET: env.ZOTERO_SECRET ?? secret(32),
    OVERLEAF_TEXLIVE: texlive ?? env.OVERLEAF_TEXLIVE,
    OVERLEAF_VERSION: currentVersion(env),
  };
  const d = domain ?? env.OVERLEAF_DOMAIN;
  if ((httpsPort || httpPort) && !d) die("--https-port / --http-port are for hosted mode (Caddy). Add --domain <domain>, e.g. bun run setup --domain localhost --https-port 8443");
  // Caddy's host ports; the defaults (443/80) are left out of .env.
  if (httpsPort) next.OVERLEAF_HTTPS_PORT = httpsPort === "443" ? undefined : httpsPort;
  if (httpPort) next.OVERLEAF_HTTP_PORT = httpPort === "80" ? undefined : httpPort;
  if (d) {
    next.OVERLEAF_DOMAIN = d;
    next.OVERLEAF_SITE_URL = publicOrigin({ ...env, ...next });
    next.COMPOSE_PROFILES = withProfile(env.COMPOSE_PROFILES, "hosted");
  } else {
    // A new --port moves the site URL with it (doctor suggests --port on a conflict).
    next.OVERLEAF_SITE_URL = (port ? undefined : env.OVERLEAF_SITE_URL) ?? `http://127.0.0.1:${next.OVERLEAF_PORT}`;
  }
  setEnv(next);
  // Local MCP (stdio via .mcp.json) runs from source with bun; install its deps alongside the stack start.
  const deps = $`bun install --cwd mcp-client --frozen-lockfile`.quiet().nothrow();
  await up();
  await createAdmin(email);
  const d2 = await deps;
  if (d2.exitCode !== 0) die(`Installing MCP dependencies failed:\n${d2.stderr}`);
  if (hosted()) await $`docker compose up -d mcp caddy`;
  console.log(`\nOverleaf: ${hosted() ? publicOrigin(readEnv()) : localUrl()}  (admin login in .env)`);
  mcpConfig([], { reveal: false });
  console.log("Check the install any time with: bun run doctor");
  if (!emailConfigured()) console.log("Optional: send invite and password emails over SMTP with bun run email:setup (see README).");
}

async function userAdd(args: string[]) {
  const email = args[0];
  if (!email?.includes("@")) die("usage: bun run user:add someone@example.com");
  const { jar, token, base } = await adminSession();
  const res = await jar.post(`${base}/admin/register`, { email }, token);
  if (!res.ok) die(`Could not create ${email} (HTTP ${res.status}): ${await res.text()}`);
  const body = (await res.json()) as { setNewPasswordUrl?: string };
  const link = body.setNewPasswordUrl ?? "(no link returned)";
  if (emailConfigured()) console.log(`Created ${email}. Overleaf emailed them an activation link; if it doesn't arrive, send this one:\n  ${link}`);
  else console.log(`Created ${email}. Send them this link to set a password:\n  ${link}`);
}

async function reset(args: string[]) {
  if (!args.includes("--yes")) die("This deletes every project and user. Re-run with: bun run reset --yes");
  await $`docker compose down -v --remove-orphans`;
  rmSync(join(ROOT, ".session"), { recursive: true, force: true });
  setEnv({ OVERLEAF_EMAIL: undefined, OVERLEAF_PASSWORD: undefined });
  console.log("Reset. Run bun run setup to start again.");
}

async function rotateToken() {
  setEnv({ MCP_TOKEN: secret(32) });
  if (hosted()) await $`docker compose up -d mcp`;
  console.log("New MCP token. Admin/automation clients need the new value; people signed in with OAuth are not affected.");
  mcpConfig();
}

// bun run texlive <package|file.sty>... [--json]: install into the running container.
// Non-interactive; --json prints {ok, installed, resolved, persistent, next} (also on failure).
async function texlive(argv: string[]) {
  const json = argv.includes("--json");
  const args = argv.filter((a) => a !== "--json");
  const full = readEnv().OVERLEAF_TEXLIVE === "full";
  const switchFull = full
    ? ""
    : " If packages go missing often, switch to the full TeX Live image (~3,700 packages): bun run setup --texlive full";
  const fail = (error: string, next: string): never => {
    if (json) {
      console.log(JSON.stringify({ ok: false, error, next }));
      process.exit(1);
    }
    die(`${error}\nNext step: ${next}`);
  };
  if (!args.length) fail("No package given.", "bun run texlive <package or missing file>, e.g. bun run texlive algorithm2e or bun run texlive algorithm2e.sty");
  const running = await $`docker compose ps --status running --services`.quiet().nothrow().text();
  if (!running.split("\n").includes("sharelatex")) fail("The sharelatex container is not running.", "bun run up, then rerun this command.");
  // Names like foo.sty / bar.cls (straight from "File `foo.sty' not found") resolve to their package.
  const resolved: Record<string, string> = {};
  const pkgs: string[] = [];
  for (const a of args) {
    if (!/\.(sty|cls|bst|bbx|cbx|def|fd|tex)$/.test(a)) {
      pkgs.push(a);
      continue;
    }
    const out = await $`docker compose exec -T sharelatex tlmgr search --global --file /${a}`.quiet().nothrow().text();
    // Output: "pkg:" lines, each followed by indented matching paths. Prefer an exact file-name match.
    let current = "";
    let pkg: string | undefined;
    for (const line of out.split("\n")) {
      const head = /^([A-Za-z0-9_.-]+):\s*$/.exec(line);
      if (head) current = head[1];
      else if (current && line.trim().endsWith(`/${a}`)) {
        pkg = current;
        break;
      }
    }
    if (!pkg) fail(`No TeX Live package provides ${a}.`, `Check the file name; it may come from a package outside TeX Live (upload the file into the project instead).${switchFull}`);
    resolved[a] = pkg;
    pkgs.push(pkg);
  }
  const res = await $`docker compose exec -T sharelatex tlmgr install ${pkgs}`.quiet().nothrow();
  if (res.exitCode !== 0) {
    const tail = (res.stdout.toString() + res.stderr.toString()).trim().split("\n").slice(-5).join("\n");
    fail(`tlmgr could not install ${pkgs.join(" ")}:\n${tail}`, `Check the package name (bun run texlive <file>.sty finds it from a missing file).${switchFull}`);
  }
  const next = `Recompile. To keep it across container recreation, add "${pkgs.join(" ")}" to TEXLIVE_PACKAGES in .env and run bun run up (builds the image locally).${switchFull}`;
  if (json) return console.log(JSON.stringify({ ok: true, installed: pkgs, resolved, persistent: false, next }));
  for (const [f, p] of Object.entries(resolved)) console.log(`${f} is in package ${p}`);
  console.log(`Installed ${pkgs.join(" ")} into the running container only.\nNext step: ${next}`);
}

const backups = backupTasks({ ROOT, ENV, readEnv, setEnv, flag, die, waitReady });
const tasks: Record<string, (args: string[]) => Promise<unknown> | unknown> = {
  setup,
  up,
  down: () => $`docker compose down`,
  logs: (a) => $`docker compose logs -f --tail=200 ${a}`,
  status: async () => {
    await $`docker compose ps`;
    mcpConfig([], { reveal: false });
  },
  "user:add": userAdd,
  ...backups,
  upgrade: (a) => upgrade(a, { readEnv, setEnv, backup: jsonTask(backups.backup) }),
  reset,
  texlive,
  "mcp:config": (a) => mcpConfig(a),
  doctor: (a) => doctor(a, { ROOT, readEnv }),
  "mcp:token": rotateToken,
  "email:setup": emailSetup,
  "email:test": emailTest,
  ...zoteroTasks,
};

const [name, ...rest] = process.argv.slice(2);
const task = tasks[name ?? ""];
if (!task) die(`usage: bun run <${Object.keys(tasks).join("|")}>`);
try {
  await task(rest);
} catch (err) {
  const e = err as { stderr?: Buffer; message?: string };
  die(e.stderr?.toString().trim() || e.message || String(err));
}
