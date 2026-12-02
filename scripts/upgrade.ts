// `bun run upgrade [--to X.Y.Z] [--dry-run]`: back up, move Overleaf to a newer
// release, verify, and roll back if the new version doesn't come up cleanly.
//
// The Overleaf version has one default: `ARG OVERLEAF_VERSION` in docker/Dockerfile.
// `bun run setup` copies it into .env as OVERLEAF_VERSION, and docker-compose.yml,
// the Dockerfile build and .github/workflows/image.yml all read it from there. An
// install only changes version through this script (or by editing .env), so a
// `git pull` that bumps the default never upgrades a running server by surprise.
//
// Also runnable directly: `bun scripts/upgrade.ts bump-default` rewrites the
// Dockerfile default to the newest release in its major (used by the weekly
// .github/workflows/bump-overleaf.yml).
import { $ } from "bun";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "..");
const DOCKERFILE = join(ROOT, "docker", "Dockerfile");
const HUB = "https://hub.docker.com/v2/repositories/sharelatex/sharelatex/tags?page_size=100";

// Minimum MongoDB / Redis per Overleaf major, from upstream release notes. This
// script never changes the database images itself: if the running ones are too
// old it stops and points at upstream's step-by-step guide.
const REQUIRES: Record<number, { mongo: string; redis: string }> = {
  6: { mongo: "8.0", redis: "7.4" },
};

// ---------- versions ----------
export type Version = [number, number, number];
export const parse = (v: string): Version | null => {
  const m = /^(\d+)\.(\d+)\.(\d+)$/.exec(v.trim());
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
};
export const cmp = (a: string, b: string): number => {
  const x = parse(a) ?? [0, 0, 0];
  const y = parse(b) ?? [0, 0, 0];
  return x[0] - y[0] || x[1] - y[1] || x[2] - y[2];
};
const major = (v: string) => (parse(v) ?? [0])[0];
/** Compare loose versions like "8.0.4" vs "8.0" or "7.4.1" vs "7.4". */
const atLeast = (have: string, min: string) => {
  const h = have.split(".").map(Number);
  const m = min.split(".").map(Number);
  for (let i = 0; i < m.length; i++) if ((h[i] ?? 0) !== m[i]) return (h[i] ?? 0) > m[i];
  return true;
};

export function defaultVersion(dockerfile = readFileSync(DOCKERFILE, "utf8")): string {
  const m = /^ARG OVERLEAF_VERSION=(\S+)$/m.exec(dockerfile);
  if (!m) throw new Error("docker/Dockerfile has no `ARG OVERLEAF_VERSION=` line");
  return m[1];
}

/** OVERLEAF_LOCAL_TAG values like 6.3.0, 6.3.0-lean, 6.3.0-full: [version, suffix]. */
const tagVersion = (tag?: string) => {
  const m = /^(\d+\.\d+\.\d+)(-.+)?$/.exec(tag ?? "");
  return m ? { version: m[1], suffix: m[2] ?? "" } : null;
};

/** Version the install runs now. OVERLEAF_LOCAL_TAG is the pre-OVERLEAF_VERSION knob. */
export function currentVersion(env: Record<string, string>, fallback = defaultVersion()): string {
  return env.OVERLEAF_VERSION || tagVersion(env.OVERLEAF_LOCAL_TAG)?.version || fallback;
}

/** Registry image (name:tag) compose will use for sharelatex with these .env values. */
export function imageRef(env: Record<string, string | undefined>, compose = readFileSync(join(ROOT, "docker-compose.yml"), "utf8")): string {
  const name = env.OVERLEAF_IMAGE_NAME || /OVERLEAF_IMAGE_NAME:-([^}]+)\}/.exec(compose)?.[1] || "ghcr.io/arts-app-lab/overleaf-selfhosted";
  return `${name}:${env.OVERLEAF_LOCAL_TAG || `${env.OVERLEAF_VERSION}-${env.OVERLEAF_TEXLIVE || "lean"}`}`;
}

/** Does a public registry have this image? null when it can't tell (other registries, offline). */
export async function published(ref: string, fetcher: typeof fetch = fetch): Promise<boolean | null> {
  const i = ref.lastIndexOf(":");
  const [name, tag] = [ref.slice(0, i), ref.slice(i + 1)];
  try {
    if (name.startsWith("ghcr.io/")) {
      const repo = name.slice("ghcr.io/".length);
      const tok = (await (await fetcher(`https://ghcr.io/token?service=ghcr.io&scope=repository:${repo}:pull`)).json()) as { token?: string };
      if (!tok.token) return null;
      const res = await fetcher(`https://ghcr.io/v2/${repo}/manifests/${tag}`, {
        method: "HEAD",
        headers: {
          authorization: `Bearer ${tok.token}`,
          accept: "application/vnd.oci.image.index.v1+json, application/vnd.docker.distribution.manifest.list.v2+json, application/vnd.oci.image.manifest.v1+json, application/vnd.docker.distribution.manifest.v2+json",
        },
      });
      return res.status === 200 ? true : res.status === 404 ? false : null;
    }
    if (/^(docker\.io\/)?sharelatex\/sharelatex$/.test(name)) {
      const res = await fetcher(`https://hub.docker.com/v2/repositories/sharelatex/sharelatex/tags/${tag}`);
      return res.status === 200 ? true : res.status === 404 ? false : null;
    }
  } catch {}
  return null;
}

export async function upstreamTags(fetcher: typeof fetch = fetch): Promise<string[]> {
  const out: string[] = [];
  let url: string | null = HUB;
  for (let page = 0; url && page < 10; page++) {
    const res = await fetcher(url);
    if (!res.ok) throw new Error(`Docker Hub tags: HTTP ${res.status}`);
    const body = (await res.json()) as { next: string | null; results: { name: string }[] };
    out.push(...body.results.map((t) => t.name).filter((n) => parse(n)));
    url = body.next;
  }
  return [...new Set(out)].sort(cmp);
}

export type Plan = { target: string | null; note?: string };

/**
 * Pick the version to move to. Default: the newest release in the current major.
 * Never skips a major (upstream migrates one major at a time), and only crosses
 * into the next major from the newest release of the current one.
 */
export function pickTarget(current: string, tags: string[], to?: string): Plan {
  if (!parse(current)) throw new Error(`Current version "${current}" is not X.Y.Z; set OVERLEAF_VERSION in .env.`);
  const stable = tags.filter((t) => parse(t)).sort(cmp);
  const latestIn = (m: number) => stable.filter((t) => major(t) === m).at(-1);
  const cur = major(current);
  if (to) {
    if (!parse(to)) throw new Error(`--to ${to}: expected X.Y.Z, e.g. bun run upgrade --to ${current}`);
    if (stable.length && !stable.includes(to)) throw new Error(`sharelatex/sharelatex:${to} is not a published release. Omit --to for the newest in your major, or pick one from https://hub.docker.com/r/sharelatex/sharelatex/tags`);
    if (cmp(to, current) <= 0) throw new Error(`Already on ${current}; ${to} is not newer. (Downgrades: bun run restore a backup.)`);
    if (major(to) > cur + 1) {
      throw new Error(`Refusing to skip a major version (${current} -> ${to}). Upgrade to ${latestIn(cur + 1) ?? `${cur + 1}.x`} first.`);
    }
    if (major(to) === cur + 1) {
      const last = latestIn(cur);
      if (last && cmp(current, last) < 0) throw new Error(`Before moving to ${major(to)}.x, upgrade to the newest ${cur}.x: bun run upgrade --to ${last}`);
    }
    return { target: to };
  }
  const last = latestIn(cur);
  if (last && cmp(last, current) > 0) return { target: last };
  const next = latestIn(cur + 1);
  return {
    target: null,
    note: next
      ? `${current} is the newest ${cur}.x. Overleaf ${cur + 1}.x is out: read its release notes (${releaseNotes(next)}), then bun run upgrade --to ${next}`
      : `${current} is the newest release.`,
  };
}

/**
 * Adapt a `bun run` task that supports --json (prints one {ok,...} object, never
 * throws) into a function that returns that object or throws with its next step.
 */
export function jsonTask(task: (args: string[]) => Promise<unknown> | unknown) {
  return async (): Promise<Record<string, any>> => {
    let captured = "";
    const write = process.stdout.write;
    process.stdout.write = ((chunk: string | Uint8Array) => ((captured += chunk.toString()), true)) as typeof process.stdout.write;
    try {
      await task(["--json"]);
    } finally {
      process.stdout.write = write;
    }
    if (process.exitCode === 1) process.exitCode = 0;
    const line = captured.trim().split("\n").at(-1) ?? "";
    let out: Record<string, any>;
    try {
      out = JSON.parse(line);
    } catch {
      throw new Error(`Backup printed no result: ${captured.slice(0, 300)}`);
    }
    if (!out.ok) throw new Error(`Backup failed: ${out.error}. ${out.next ?? ""}`.trim());
    return out;
  };
}

export const releaseNotes = (v: string) =>
  `https://docs.overleaf.com/on-premises/release-notes/release-notes-${major(v)}.x.x#server-pro-${v}`;

// ---------- the running stack ----------
export type Deps = {
  readEnv: () => Record<string, string>;
  setEnv: (values: Record<string, string | undefined>) => Record<string, string>;
  /** Take a backup (`bun run backup`); throws if it fails. */
  backup: () => Promise<{ dir?: string; restore?: string }>;
};

const baseUrl = (env: Record<string, string>) => `http://127.0.0.1:${env.OVERLEAF_PORT ?? "8600"}`;

async function statusOk(base: string): Promise<boolean> {
  try {
    return (await fetch(`${base}/status`)).ok;
  } catch {
    return false;
  }
}
async function waitStatus(base: string, seconds: number): Promise<boolean> {
  const out = json ? process.stderr : process.stdout;
  out.write("Waiting for /status");
  for (let i = 0; i < seconds / 2; i++) {
    if (await statusOk(base)) return (console.log(" ok"), true);
    out.write(".");
    await Bun.sleep(2000);
  }
  console.log(" timed out");
  return false;
}

/** Sign in as the admin from .env and load the project list. Returns why it failed, or null. */
export async function loginWorks(env: Record<string, string>): Promise<string | null> {
  const base = baseUrl(env);
  const cookies = new Map<string, string>();
  const take = (r: Response) => {
    for (const c of r.headers.getSetCookie()) {
      const [pair] = c.split(";");
      cookies.set(pair.slice(0, pair.indexOf("=")), pair.slice(pair.indexOf("=") + 1));
    }
  };
  const cookie = () => [...cookies].map(([k, v]) => `${k}=${v}`).join("; ");
  try {
    const page = await fetch(`${base}/login`, { redirect: "manual" });
    take(page);
    const csrf = /ol-csrfToken" content="([^"]+)"/.exec(await page.text())?.[1];
    if (!csrf) return "no CSRF token on /login";
    const res = await fetch(`${base}/login`, {
      method: "POST",
      redirect: "manual",
      headers: { cookie: cookie(), "content-type": "application/json", "x-csrf-token": csrf },
      body: JSON.stringify({ email: env.OVERLEAF_EMAIL, password: env.OVERLEAF_PASSWORD, _csrf: csrf }),
    });
    take(res);
    if (res.status >= 400) return `login returned HTTP ${res.status}`;
    const list = await fetch(`${base}/user/projects`, { headers: { cookie: cookie() }, redirect: "manual" });
    if (!list.ok) return `project list returned HTTP ${list.status}`;
    await list.json();
    return null;
  } catch (e) {
    return String((e as Error).message ?? e);
  }
}

export const mongoEval = async (js: string) =>
  (await $`docker compose exec -T mongo mongosh --quiet sharelatex --eval ${js}`.cwd(ROOT).quiet().text()).trim();

async function counts(): Promise<string> {
  return mongoEval("print(db.projects.countDocuments() + ' projects, ' + db.users.countDocuments() + ' users')");
}

export async function checkDatabases(target: string) {
  const need = REQUIRES[major(target)];
  if (!need) {
    console.log(`No known MongoDB/Redis minimums for ${major(target)}.x here; check the release notes before continuing.`);
    return;
  }
  const mongo = await mongoEval("print(db.version())");
  const redisInfo = await $`docker compose exec -T redis redis-cli INFO server`.cwd(ROOT).quiet().text();
  const redis = /redis_version:(\S+)/.exec(redisInfo)?.[1] ?? "0";
  const problems: string[] = [];
  if (!atLeast(mongo, need.mongo)) {
    problems.push(`MongoDB ${mongo} is older than ${need.mongo}. Upgrade one major at a time (bump mongo: in docker-compose.yml, bun run up, then set featureCompatibilityVersion): https://docs.overleaf.com/on-premises/maintenance/updating-mongodb`);
  }
  if (!atLeast(redis, need.redis)) problems.push(`Redis ${redis} is older than ${need.redis}. Bump redis: in docker-compose.yml and bun run up.`);
  if (problems.length) throw new Error(`Overleaf ${target} needs newer databases:\n  ${problems.join("\n  ")}`);
  console.log(`Databases OK for ${target}: MongoDB ${mongo}, Redis ${redis}.`);
}

const VERSION_KEYS = ["OVERLEAF_VERSION", "OVERLEAF_LOCAL_TAG", "OVERLEAF_IMAGE"] as const;

/** .env changes that move the install to `target`. */
export function envFor(env: Record<string, string>, current: string, target: string): Record<string, string | undefined> {
  const next: Record<string, string | undefined> = { OVERLEAF_VERSION: target };
  if (env.OVERLEAF_LOCAL_TAG) {
    // Old .env files: keep the tag's shape (6.3.0, 6.3.0-full, ...) and move its version.
    const t = tagVersion(env.OVERLEAF_LOCAL_TAG);
    if (!t || t.version !== current) {
      throw new Error(`OVERLEAF_LOCAL_TAG=${env.OVERLEAF_LOCAL_TAG} in .env pins a custom image tag. Remove it (the tag then follows OVERLEAF_VERSION and OVERLEAF_TEXLIVE) and rerun.`);
    }
    next.OVERLEAF_LOCAL_TAG = `${target}${t.suffix}`;
  }
  if (env.OVERLEAF_IMAGE) {
    if (env.OVERLEAF_IMAGE !== `sharelatex/sharelatex:${current}`) {
      throw new Error(`OVERLEAF_IMAGE=${env.OVERLEAF_IMAGE} in .env pins a custom base image. Remove it (or point it at the new version) and rerun.`);
    }
    next.OVERLEAF_IMAGE = undefined; // the build arg defaults to sharelatex/sharelatex:$OVERLEAF_VERSION
  }
  return next;
}

/** The sharelatex image compose resolves from .env (`config --images` also lists dependencies). */
export const sharelatexImage = async () =>
  ((await $`docker compose config --format json`.cwd(ROOT).quiet().json()) as { services: Record<string, { image?: string }> }).services.sharelatex?.image ?? "";

/** Image the running sharelatex container was created from. */
async function runningImage(): Promise<string> {
  const id = (await $`docker compose ps -q sharelatex`.cwd(ROOT).quiet().text()).trim();
  return id ? (await $`docker inspect --format {{.Config.Image}} ${id}`.quiet().text()).trim() : "";
}

async function fetchImage(env: Record<string, string>): Promise<boolean> {
  const img = await sharelatexImage();
  const custom = env.TEXLIVE_PACKAGES || env.TEXLIVE_SCHEME || env.OVERLEAF_IMAGE;
  if (!custom) {
    console.log(`Pulling ${img}`);
    if ((await $`docker compose pull --quiet sharelatex 1>&2`.cwd(ROOT).nothrow()).exitCode === 0) return true;
    console.log(`No prebuilt ${img}. Building locally (about 25 minutes).`);
  } else {
    console.log("Custom TeX Live in .env: building the image locally (slow).");
  }
  return (await $`docker compose build sharelatex 1>&2`.cwd(ROOT).nothrow()).exitCode === 0;
}

function flag(args: string[], name: string): string | undefined {
  const i = args.indexOf(`--${name}`);
  if (i === -1) return undefined;
  const v = args[i + 1];
  if (!v || v.startsWith("--")) throw new Error(`--${name} needs a value`);
  return v;
}

/** Machine-readable result of `bun run upgrade --json` (always printed, on success and failure). */
export type Report = {
  ok: boolean;
  dryRun: boolean;
  current?: string;
  target?: string | null;
  releaseNotes?: string;
  requires?: { mongo: string; redis: string } | null;
  envChanges?: Record<string, string | null>;
  upToDate?: boolean;
  note?: string;
  before?: string;
  after?: string;
  image?: string;
  prebuilt?: boolean | null;
  backup?: string;
  restore?: string;
  rolledBack?: boolean;
  error?: string;
  next?: string;
};
let json = false;

/**
 * bun run upgrade [--to X.Y.Z] [--dry-run] [--json]. Never prompts. With --json,
 * progress goes to stderr and stdout carries exactly one Report object.
 */
export async function upgrade(args: string[], deps: Deps) {
  json = args.includes("--json");
  const report: Report = { ok: false, dryRun: args.includes("--dry-run") };
  const log = console.log;
  if (json) console.log = console.error; // includes deps.backup()'s output
  try {
    await run(args, deps, report);
    report.ok = true;
  } catch (e) {
    const msg = (e as Error).message ?? String(e);
    report.error = msg;
    report.next ??= nextStep(msg);
    if (!json) throw new Error(report.next && !msg.includes(report.next) ? `${msg}\nNext: ${report.next}` : msg);
  } finally {
    console.log = log;
  }
  if (json) {
    console.log(JSON.stringify(report, null, 2));
    if (!report.ok) process.exit(1);
  }
}

/** The one command to run next, for errors whose message doesn't already end with one. */
function nextStep(msg: string): string | undefined {
  const cmd = [...msg.matchAll(/bun run [a-z:]+(?: [^\s()]+)*/g)].at(-1)?.[0];
  if (cmd) return cmd.replace(/[.,:]$/, "");
  if (/Docker Hub/.test(msg)) return "bun run upgrade --to X.Y.Z (pick a release from https://hub.docker.com/r/sharelatex/sharelatex/tags)";
  if (/docker|compose/i.test(msg)) return "Check Docker is running (docker compose ps), then bun run upgrade again";
  return undefined;
}

const USAGE = "usage: bun run upgrade [--to X.Y.Z] [--dry-run] [--json]";

async function run(args: string[], deps: Deps, report: Report) {
  const dryRun = report.dryRun;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--to") i++;
    else if (args[i] !== "--dry-run" && args[i] !== "--json") throw new Error(`Unknown option ${args[i]}. ${USAGE}`);
  }
  const to = flag(args, "to");
  const env = deps.readEnv();
  const current = currentVersion(env);
  report.current = current;

  let tags: string[] = [];
  try {
    tags = await upstreamTags();
  } catch (e) {
    if (!to) throw new Error(`Could not list releases from Docker Hub (${(e as Error).message}). Pass --to X.Y.Z to choose one.`);
    console.log(`Could not list releases from Docker Hub; trusting --to ${to}.`);
  }
  const plan = pickTarget(current, tags, to);
  report.target = plan.target;
  report.note = plan.note;
  console.log(`Current:  Overleaf ${current}`);
  if (!plan.target) {
    console.log(`Up to date. ${plan.note ?? ""}`.trim());
    report.upToDate = true;
    report.next = /bun run upgrade --to \S+/.exec(plan.note ?? "")?.[0];
    return;
  }
  const target = plan.target;
  const changes = envFor(env, current, target);
  const need = REQUIRES[major(target)];
  report.releaseNotes = releaseNotes(target);
  report.requires = need ?? null;
  report.envChanges = Object.fromEntries(Object.entries(changes).filter(([k, v]) => v !== undefined || env[k] !== undefined).map(([k, v]) => [k, v ?? null]));
  const nextImage = imageRef({ ...env, ...changes });
  const custom = Boolean(env.TEXLIVE_PACKAGES || env.TEXLIVE_SCHEME || env.OVERLEAF_IMAGE);
  const prebuilt = custom ? false : await published(nextImage);
  report.image = nextImage;
  report.prebuilt = prebuilt;
  const step4 = custom
    ? `build ${nextImage} locally (custom TeX Live / base image in .env; slow) and restart`
    : prebuilt === false
      ? `no prebuilt ${nextImage} yet: build it locally (lean ~10 min, full ~25 min) and restart`
      : `pull ${nextImage}${prebuilt ? "" : " (or build it locally if the pull fails)"} and restart`;
  console.log(`Target:   Overleaf ${target}`);
  console.log(`Image:    ${nextImage}${custom ? " (built locally)" : prebuilt ? " (prebuilt)" : prebuilt === false ? " (not published: will build)" : ""}`);
  console.log(`Notes:    ${releaseNotes(target)}`);
  console.log(`Needs:    ${need ? `MongoDB >= ${need.mongo}, Redis >= ${need.redis} (checked before anything changes; never bumped automatically)` : "see release notes for MongoDB/Redis minimums"}`);
  console.log(`Plan:
  1. check Overleaf is up, the admin can sign in, and the databases are new enough
  2. bun run backup
  3. set ${Object.entries(changes).filter(([k, v]) => v !== undefined || env[k] !== undefined).map(([k, v]) => (v === undefined ? `-${k}` : `${k}=${v}`)).join(" ")} in .env
  4. ${step4}
  5. wait for /status, sign in as the admin, compare project and user counts
  6. on any failure: put the previous version back in .env, restart it, and print the restore command`);
  if (dryRun) {
    console.log("\nDry run: nothing changed. To apply: bun run upgrade" + (to ? ` --to ${to}` : ""));
    report.next = "bun run upgrade" + (to ? ` --to ${to}` : "");
    return;
  }

  // 1. preflight
  if (!env.OVERLEAF_INVITE_TOKEN_SECRET) throw new Error("No .env yet. Run: bun run setup");
  if (!env.OVERLEAF_EMAIL || !env.OVERLEAF_PASSWORD) throw new Error("No admin in .env, so the upgrade can't be verified. Run: bun run setup");
  const base = baseUrl(env);
  if (!(await statusOk(base))) throw new Error("Overleaf is not running. Start it (bun run up) so the upgrade can be verified.");
  const preLogin = await loginWorks(env);
  if (preLogin) throw new Error(`Admin sign-in fails before the upgrade (${preLogin}); fix that first.`);
  await checkDatabases(target);
  const before = await counts();
  console.log(`Before:   ${before}`);
  report.before = before;

  // 2. backup
  const taken = await deps.backup();
  const backupDir = taken.dir;
  const restoreHint = taken.restore ?? "bun run restore latest --yes";
  report.backup = backupDir;
  report.restore = restoreHint;

  // 3-4. switch version and start it
  const previous = Object.fromEntries(VERSION_KEYS.map((k) => [k, env[k]]));
  previous.OVERLEAF_VERSION ??= current;
  const rollback = async (why: string): Promise<never> => {
    console.log(`\nUpgrade failed: ${why}\nRolling back to ${current}.`);
    deps.setEnv(previous);
    await $`docker compose up -d --remove-orphans 1>&2`.cwd(ROOT).nothrow();
    const back = await waitStatus(base, 300);
    report.rolledBack = true;
    report.next = restoreHint;
    throw new Error(
      `Upgrade to ${target} failed: ${why}\n` +
        `${back ? `Rolled back: Overleaf ${current} is running again.` : `Overleaf ${current} did not come back; see bun run logs.`}\n` +
        `If projects or users look wrong (the new version may have migrated data), restore the backup taken just now:\n  ${restoreHint}`,
    );
  };
  // Bun loads .env into process.env at startup, and compose prefers the process
  // environment over .env, so drop the version keys and let compose read the file.
  for (const k of VERSION_KEYS) delete process.env[k];
  $.env({ ...process.env } as Record<string, string>);
  const nextEnv = deps.setEnv(changes);
  if (!(await fetchImage(nextEnv))) {
    deps.setEnv(previous);
    throw new Error(`Could not pull or build the ${target} image. Nothing was restarted; .env is back on ${current}.`);
  }
  if ((await $`docker compose up -d --remove-orphans 1>&2`.cwd(ROOT).nothrow()).exitCode !== 0) await rollback("docker compose up failed");

  // 5. verify (first start of a new version runs migrations, so allow time)
  const want = await sharelatexImage();
  const have = await runningImage();
  if (have !== want) await rollback(`sharelatex runs ${have || "nothing"}, expected ${want}`);
  if (!(await waitStatus(base, 900))) await rollback("/status never came up");
  const postLogin = await loginWorks(nextEnv);
  if (postLogin) await rollback(`admin sign-in failed: ${postLogin}`);
  const after = await counts().catch((e) => `error: ${(e as Error).message}`);
  report.after = after;
  report.image = want;
  if (after !== before) await rollback(`counts changed: before ${before}, after ${after}`);

  console.log(`\nUpgraded Overleaf ${current} -> ${target} (${want}). ${after}; admin sign-in works.`);
  console.log(`Backup from before the upgrade: ${backupDir ?? "backups/"} (restore: ${restoreHint})`);
  console.log(`Release notes: ${releaseNotes(target)}`);
}

// ---------- weekly default bump (CI) ----------
async function bumpDefault() {
  const text = readFileSync(DOCKERFILE, "utf8");
  const current = defaultVersion(text);
  const plan = pickTarget(current, await upstreamTags());
  if (plan.note) console.error(plan.note);
  if (!plan.target) return;
  writeFileSync(DOCKERFILE, text.replace(/^ARG OVERLEAF_VERSION=\S+$/m, `ARG OVERLEAF_VERSION=${plan.target}`));
  console.log(plan.target);
}

if (import.meta.main) {
  if (process.argv[2] === "bump-default") await bumpDefault();
  else console.error("usage: bun scripts/upgrade.ts bump-default   (the upgrade itself is bun run upgrade)");
}
