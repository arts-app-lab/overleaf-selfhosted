// Backups: one-off (`backup`), scheduled in Docker (`backup:schedule`, `backup:now`,
// `backup:list`), and `restore`. The scheduled side is the `backup` compose service
// (docker/backup): it dumps mongo, tars overleaf-data, keeps the newest BACKUP_KEEP,
// and copies each backup to BACKUP_RCLONE_REMOTE without the env file (secrets).
import { $ } from "bun";
import { existsSync, readFileSync, writeFileSync, mkdirSync, readdirSync, statSync } from "node:fs";
import { isAbsolute, join, relative } from "node:path";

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
  const { ROOT, ENV, readEnv, setEnv, flag, die, waitReady } = ctx;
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

  async function backup() {
    const stamp = new Date().toISOString().replace(/:/g, "").slice(0, 17) + "Z";
    const dir = join(manualDir, stamp);
    mkdirSync(dir, { recursive: true });
    await $`docker compose exec -T mongo mongodump --quiet --archive --gzip --db sharelatex > ${join(dir, "mongo.archive.gz")}`;
    await $`docker compose exec -T sharelatex tar czf - -C /var/lib/overleaf . > ${join(dir, "sharelatex-data.tgz")}`;
    writeFileSync(join(dir, "env"), readFileSync(ENV), { mode: 0o600 });
    console.log(`Backup written to backups/${stamp}. Restore with: bun run restore backups/${stamp}`);
  }

  // A path, a stamp from backups/ or the scheduled dir, "latest", or a stamp only on the remote.
  async function resolveBackup(arg: string): Promise<string> {
    const env = readEnv();
    if (arg === "latest") {
      const all = [...stamps(manualDir).map((s) => join(manualDir, s)), ...stamps(scheduledDir(env)).map((s) => join(scheduledDir(env), s))];
      all.sort((a, b) => (a.split("/").pop()! < b.split("/").pop()! ? -1 : 1));
      if (!all.length) return die("No local backups. See: bun run backup:list");
      return all[all.length - 1];
    }
    for (const c of [arg, join(manualDir, arg), join(scheduledDir(env), arg)]) {
      if (existsSync(join(c, "mongo.archive.gz"))) return c;
    }
    if (env.BACKUP_RCLONE_REMOTE && STAMP.test(arg)) {
      console.log(`Not found locally; fetching ${arg} from ${env.BACKUP_RCLONE_REMOTE}`);
      ensureDir();
      await $`docker compose run --rm --no-deps backup fetch ${arg}`;
      const d = join(scheduledDir(env), arg);
      if (existsSync(join(d, "mongo.archive.gz"))) return d;
    }
    return die(`No backup at ${arg}. See: bun run backup:list`);
  }

  async function restore(args: string[]) {
    const arg = args.find((a) => !a.startsWith("--"));
    if (!arg) return die("usage: bun run restore <backups/<stamp> | <stamp> | latest> --yes");
    if (!args.includes("--yes")) die(`This replaces every project and user with the backup. Re-run with --yes:\n  bun run restore ${arg} --yes`);
    const dir = await resolveBackup(arg);
    console.log(`Restoring ${rel(dir)}`);
    await $`docker compose exec -T mongo mongorestore --quiet --archive --gzip --drop < ${join(dir, "mongo.archive.gz")}`;
    await $`docker compose exec -T sharelatex tar xzf - -C /var/lib/overleaf < ${join(dir, "sharelatex-data.tgz")}`;
    await $`docker compose restart sharelatex`;
    await waitReady();
    console.log(
      existsSync(join(dir, "env"))
        ? "Restored. If the admin password differs, copy OVERLEAF_EMAIL/OVERLEAF_PASSWORD from the backup's env file."
        : "Restored. This backup has no env file (remote copies never include it); keep your current .env.",
    );
  }

  async function schedule(args: string[]) {
    const env = readEnv();
    if (!env.OVERLEAF_INVITE_TOKEN_SECRET) die("No .env yet. Run: bun run setup");
    if (args.includes("--off")) {
      setEnv({ COMPOSE_PROFILES: withProfile(env.COMPOSE_PROFILES, "backup", false) });
      await $`docker compose rm -sfv backup`;
      return console.log("Scheduled backups off. Existing backups are kept.");
    }
    const every = flag(args, "every");
    const keep = flag(args, "keep");
    const remote = flag(args, "remote");
    if (every && !/^\d+[smhd]$/.test(every)) die("--every takes a number and a unit, e.g. 30m, 6h, 1d");
    if (keep && !(Number.parseInt(keep) >= 1)) die("--keep takes a number >= 1");
    const next = setEnv({
      BACKUP_INTERVAL: every ?? env.BACKUP_INTERVAL ?? "6h",
      BACKUP_KEEP: keep ?? env.BACKUP_KEEP ?? "14",
      BACKUP_RCLONE_REMOTE: remote === "none" ? undefined : (remote ?? env.BACKUP_RCLONE_REMOTE),
      COMPOSE_PROFILES: withProfile(env.COMPOSE_PROFILES, "backup"),
    });
    ensureDir();
    await $`docker compose up -d --build backup`;
    console.log(
      `Backing up every ${next.BACKUP_INTERVAL}, keeping ${next.BACKUP_KEEP} in ${rel(scheduledDir(next))}` +
        (next.BACKUP_RCLONE_REMOTE ? `, uploading to ${next.BACKUP_RCLONE_REMOTE} (without the env file)` : "") +
        ".\nThe first backup runs now. Logs: bun run logs backup",
    );
  }

  async function now() {
    if (!readEnv().OVERLEAF_INVITE_TOKEN_SECRET) die("No .env yet. Run: bun run setup");
    ensureDir();
    await $`docker compose run --rm --no-deps --build backup once`;
    const latest = stamps(scheduledDir()).pop();
    if (latest) console.log(`Restore with: bun run restore ${latest} --yes`);
  }

  async function list() {
    const env = readEnv();
    for (const [label, dir] of [
      ["backups (bun run backup)", manualDir],
      [`${rel(scheduledDir(env))} (scheduled)`, scheduledDir(env)],
    ] as const) {
      const s = stamps(dir).reverse();
      console.log(`${label}:${s.length ? "" : " none"}`);
      for (const st of s) console.log(`  ${st}  ${sizeOf(join(dir, st))}${existsSync(join(dir, st, "env")) ? "" : "  (no env)"}`);
    }
    if (env.BACKUP_RCLONE_REMOTE) {
      console.log(`remote ${env.BACKUP_RCLONE_REMOTE}:`);
      ensureDir();
      const out = await $`docker compose run --rm --no-deps -T backup list`.quiet().text();
      console.log(out.split("\n").filter((l) => l.startsWith("  ")).join("\n") || "  none");
    }
    console.log("Restore one with: bun run restore <stamp> --yes  (or: latest)");
  }

  return { backup, restore, "backup:schedule": schedule, "backup:now": now, "backup:list": list };
}
