// Backups: one-off (`backup`), scheduled in Docker (`backup:schedule`, `backup:now`,
// `backup:list`), and `restore`. The scheduled side is the `backup` compose service
// (docker/backup): it dumps mongo, tars overleaf-data, keeps the newest BACKUP_KEEP,
// and copies each backup to BACKUP_RCLONE_REMOTE without the env file (secrets).
import { $ } from "bun";
import { existsSync, readFileSync, writeFileSync, mkdirSync, readdirSync, statSync } from "node:fs";
import { isAbsolute, join, relative } from "node:path";
import { restoreFromToolkit } from "./toolkit.ts";

export interface Ctx {
  ROOT: string;
  ENV: string;
  readEnv: () => Record<string, string>;
  setEnv: (values: Record<string, string | undefined>) => Record<string, string>;
  flag: (args: string[], name: string) => string | undefined;
  die: (msg: string) => never;
  waitReady: () => Promise<void>;
}

const STAMP = /^\d{4}-\d{2}-\d{2}T\d{4,6}Z$/;

/** COMPOSE_PROFILES is a comma list; add or remove one entry, keeping the rest. */
export function withProfile(list: string | undefined, profile: string, on = true): string | undefined {
  const set = new Set((list ?? "").split(",").map((s) => s.trim()).filter(Boolean));
  if (on) set.add(profile);
  else set.delete(profile);
  return set.size ? [...set].join(",") : undefined;
}

export function backupTasks(ctx: Ctx) {
  const { ROOT, ENV, readEnv, setEnv, waitReady } = ctx;
  const manualDir = join(ROOT, "backups");
  const scheduledDir = (env = readEnv()) => {
    const d = env.BACKUP_DIR || "./backups/scheduled";
    return isAbsolute(d) ? d : join(ROOT, d);
  };
  const rel = (p: string) => (p.startsWith(ROOT) ? relative(ROOT, p) : p);
  // Create the bind-mount source ourselves so it (and every backup) is owned by this user, not root.
  const ensureDir = () => {
    const d = scheduledDir();
    mkdirSync(d, { recursive: true });
    return d;
  };
  const stamps = (dir: string) =>
    existsSync(dir)
      ? readdirSync(dir)
          .filter((n) => STAMP.test(n) && existsSync(join(dir, n, "mongo.archive.gz")))
          .sort()
      : [];
  const sizeOf = (dir: string) => {
    let n = 0;
    for (const f of readdirSync(dir)) n += statSync(join(dir, f)).size;
    return n < 1 << 20 ? `${(n / 1024).toFixed(0)}K` : `${(n / (1 << 20)).toFixed(1)}M`;
  };

  // ----- agent-friendly plumbing: --json, failures that say what to do next -----
  // With --json, stdout carries exactly one JSON object ({ok:true,...} or {ok:false,error,next});
  // human progress goes to stderr and docker output is captured.
  class Fail extends Error {
    constructor(msg: string, readonly next: string) {
      super(msg);
    }
  }
  const fail = (msg: string, next: string): never => {
    throw new Fail(msg, next);
  };
  let json = false;
  const sh = (strings: TemplateStringsArray, ...vals: unknown[]) => {
    const p = $(strings, ...(vals as Parameters<typeof $> extends [unknown, ...infer R] ? R : never));
    return json ? p.quiet() : p;
  };
  const flag = (args: string[], name: string) => {
    const i = args.indexOf(`--${name}`);
    if (i === -1) return undefined;
    const v = args[i + 1];
    if (!v || v.startsWith("--")) fail(`--${name} needs a value.`, `Pass one, e.g. bun run backup:schedule --${name} ${{ every: "6h", keep: "14", remote: "s3:bucket/overleaf" }[name] ?? "<value>"}`);
    return v;
  };
  const say = (msg: string) => console.log(msg);
  const needEnv = (env = readEnv()) => {
    if (!env.OVERLEAF_INVITE_TOKEN_SECRET) fail("No .env yet.", "bun run setup");
  };
  const task =
    (fn: (args: string[]) => Promise<Record<string, unknown>>) =>
    async (raw: string[]) => {
      json = raw.includes("--json");
      const args = raw.filter((a) => a !== "--json");
      const out = process.stdout.write.bind(process.stdout);
      const log = console.log;
      if (json) {
        process.stdout.write = process.stderr.write.bind(process.stderr) as typeof process.stdout.write;
        console.log = console.error;
      }
      const emit = (o: unknown) => out(JSON.stringify(o) + "\n");
      try {
        const result = await fn(args);
        if (json) emit({ ok: true, ...result });
      } catch (err) {
        const e = err as { stderr?: Buffer; message?: string; next?: string };
        const msg = e.stderr?.toString().trim() || e.message || String(err);
        const next = e.next ?? "Check the stack with: bun run status   and logs with: bun run logs backup";
        if (json) emit({ ok: false, error: msg, next });
        else console.error(`${msg}\nNext: ${next}`);
        process.exitCode = 1;
      } finally {
        process.stdout.write = out;
        console.log = log;
      }
    };

  async function backup() {
    const stamp = new Date().toISOString().replace(/:/g, "").slice(0, 17) + "Z";
    const dir = join(manualDir, stamp);
    mkdirSync(dir, { recursive: true });
    await sh`docker compose exec -T mongo mongodump --quiet --archive --gzip --db sharelatex > ${join(dir, "mongo.archive.gz")}`;
    await sh`docker compose exec -T sharelatex tar czf - -C /var/lib/overleaf . > ${join(dir, "sharelatex-data.tgz")}`;
    writeFileSync(join(dir, "env"), readFileSync(ENV), { mode: 0o600 });
    say(`Backup written to backups/${stamp}. Restore with: bun run restore ${stamp} --yes`);
    return { stamp, dir: rel(dir), restore: `bun run restore ${stamp} --yes` };
  }

  // A path, a stamp from backups/ or the scheduled dir, "latest", or a stamp only on the remote.
  async function resolveBackup(arg: string): Promise<string> {
    const env = readEnv();
    if (arg === "latest") {
      const all = [...stamps(manualDir).map((s) => join(manualDir, s)), ...stamps(scheduledDir(env)).map((s) => join(scheduledDir(env), s))];
      all.sort((a, b) => (a.split("/").pop()! < b.split("/").pop()! ? -1 : 1));
      if (!all.length) fail("No local backups.", "Make one with: bun run backup:now   (or list remote ones: bun run backup:list)");
      return all[all.length - 1];
    }
    for (const c of [arg, join(manualDir, arg), join(scheduledDir(env), arg)]) {
      if (existsSync(join(c, "mongo.archive.gz"))) return c;
    }
    if (env.BACKUP_RCLONE_REMOTE && STAMP.test(arg)) {
      say(`Not found locally; fetching ${arg} from ${env.BACKUP_RCLONE_REMOTE}`);
      ensureDir();
      await sh`docker compose run --rm --no-deps -T backup fetch ${arg}`;
      const d = join(scheduledDir(env), arg);
      if (existsSync(join(d, "mongo.archive.gz"))) return d;
    }
    return fail(`No backup at ${arg}.`, "Pick a stamp from: bun run backup:list --json   then: bun run restore <stamp> --yes");
  }

  async function restore(args: string[]) {
    if (args.includes("--from-toolkit")) {
      return restoreFromToolkit(args, { ROOT, json, readEnv, say, fail, backup });
    }
    const arg = args.find((a) => !a.startsWith("--"));
    if (!arg) fail("No backup given.", "bun run restore latest --yes   (or a stamp from bun run backup:list)");
    if (!args.includes("--yes")) fail("Restore replaces every project and user with the backup.", `Re-run with --yes: bun run restore ${arg} --yes`);
    const dir = await resolveBackup(arg!);
    say(`Restoring ${rel(dir)}`);
    await sh`docker compose exec -T mongo mongorestore --quiet --archive --gzip --drop < ${join(dir, "mongo.archive.gz")}`;
    await sh`docker compose exec -T sharelatex tar xzf - -C /var/lib/overleaf < ${join(dir, "sharelatex-data.tgz")}`;
    await sh`docker compose restart sharelatex`;
    await waitReady();
    const hasEnv = existsSync(join(dir, "env"));
    say(
      hasEnv
        ? "Restored. If the admin password differs, copy OVERLEAF_EMAIL/OVERLEAF_PASSWORD from the backup's env file."
        : "Restored. This backup has no env file (remote copies never include it); keep your current .env.",
    );
    return { restored: rel(dir), hasEnv };
  }

  async function schedule(args: string[]) {
    const env = readEnv();
    needEnv(env);
    if (args.includes("--off")) {
      setEnv({ COMPOSE_PROFILES: withProfile(env.COMPOSE_PROFILES, "backup", false) });
      await sh`docker compose rm -sfv backup`;
      say("Scheduled backups off. Existing backups are kept.");
      return { enabled: false };
    }
    const every = flag(args, "every");
    const keep = flag(args, "keep");
    const remote = flag(args, "remote");
    if (every && !/^\d+[smhd]$/.test(every)) fail(`--every ${every} is not an interval.`, "Use a number and a unit: --every 30m, --every 6h, --every 1d");
    if (keep && !(Number.parseInt(keep) >= 1)) fail(`--keep ${keep} is not a count.`, "Use a whole number >= 1: --keep 14");
    if (remote && remote !== "none" && !remote.includes(":")) fail(`--remote ${remote} is not an rclone remote.`, "Use name:path (e.g. --remote s3:bucket/overleaf), configured per README \"Backups\"; or --remote none");
    const next = setEnv({
      BACKUP_INTERVAL: every ?? env.BACKUP_INTERVAL ?? "6h",
      BACKUP_KEEP: keep ?? env.BACKUP_KEEP ?? "14",
      BACKUP_RCLONE_REMOTE: remote === "none" ? undefined : (remote ?? env.BACKUP_RCLONE_REMOTE),
      COMPOSE_PROFILES: withProfile(env.COMPOSE_PROFILES, "backup"),
    });
    ensureDir();
    await sh`docker compose up -d --build backup`;
    say(
      `Backing up every ${next.BACKUP_INTERVAL}, keeping ${next.BACKUP_KEEP} in ${rel(scheduledDir(next))}` +
        (next.BACKUP_RCLONE_REMOTE ? `, uploading to ${next.BACKUP_RCLONE_REMOTE} (without the env file)` : "") +
        ".\nThe first backup runs now. Logs: bun run logs backup",
    );
    return { enabled: true, interval: next.BACKUP_INTERVAL, keep: Number(next.BACKUP_KEEP), dir: rel(scheduledDir(next)), remote: next.BACKUP_RCLONE_REMOTE ?? null };
  }

  async function now() {
    needEnv();
    ensureDir();
    const before = new Set(stamps(scheduledDir()));
    await sh`docker compose run --rm --no-deps --build -T backup once`;
    const stamp = stamps(scheduledDir()).filter((s) => !before.has(s)).pop();
    if (!stamp) fail("The backup container finished but wrote no backup.", "See its output above, or: bun run logs backup");
    say(`Wrote ${rel(join(scheduledDir(), stamp!))}. Restore with: bun run restore ${stamp} --yes`);
    return { stamp, dir: rel(join(scheduledDir(), stamp!)), remote: readEnv().BACKUP_RCLONE_REMOTE ?? null, restore: `bun run restore ${stamp} --yes` };
  }

  async function list() {
    const env = readEnv();
    const local: { stamp: string; source: string; dir: string; bytes: number; size: string; hasEnv: boolean }[] = [];
    for (const [source, label, dir] of [
      ["manual", "backups (bun run backup)", manualDir],
      ["scheduled", `${rel(scheduledDir(env))} (scheduled)`, scheduledDir(env)],
    ] as const) {
      const s = stamps(dir).reverse();
      say(`${label}:${s.length ? "" : " none"}`);
      for (const st of s) {
        const d = join(dir, st);
        const bytes = readdirSync(d).reduce((n, f) => n + statSync(join(d, f)).size, 0);
        const item = { stamp: st, source, dir: rel(d), bytes, size: sizeOf(d), hasEnv: existsSync(join(d, "env")) };
        local.push(item);
        say(`  ${st}  ${item.size}${item.hasEnv ? "" : "  (no env)"}`);
      }
    }
    let remote: string[] | null = null;
    if (env.BACKUP_RCLONE_REMOTE) {
      say(`remote ${env.BACKUP_RCLONE_REMOTE}:`);
      ensureDir();
      const out = await $`docker compose run --rm --no-deps -T backup list`.quiet().text();
      remote = out.split("\n").filter((l) => l.startsWith("  ")).map((l) => l.trim());
      say(remote.map((r) => `  ${r}`).join("\n") || "  none");
    }
    say("Restore one with: bun run restore <stamp> --yes  (or: latest)");
    return { local, remote, remoteName: env.BACKUP_RCLONE_REMOTE ?? null };
  }

  return {
    backup: task(backup),
    restore: task(restore),
    "backup:schedule": task(schedule),
    "backup:now": task(now),
    "backup:list": task(list),
  };
}
