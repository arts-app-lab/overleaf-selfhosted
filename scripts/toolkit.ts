// `bun run restore --from-toolkit <tarball|dir> [--yes] [--json]`: migrate an Overleaf
// Toolkit install (github.com/overleaf/toolkit) into this repo. Supported input
// (README "Migrating from Overleaf Toolkit"):
//   1. overleaf-runtime's scripts/backup.sh tarball: mongo.archive.gz (mongodump
//      --archive --gzip --db sharelatex), overleaf-data.tar (toolkit data/overleaf,
//      members overleaf/...), version (toolkit config/version).
//   2. Any .tar / .tar.gz, or a directory, holding a mongodump of the sharelatex DB
//      (an --archive file named *.archive or *.archive.gz, or a mongodump --out
//      directory .../sharelatex/*.bson[.gz]) and the toolkit's Overleaf data
//      directory (recognised by data/user_files, data/history or data/template_files
//      inside it, e.g. data/overleaf/ of a tarred toolkit folder). A config/version
//      or version file is read when present.
// Everything runs through docker compose (mongo for the dump, a one-off sharelatex
// container for the files); the only host path used is the input itself.
import { $ } from "bun";
import { existsSync, readdirSync, readFileSync, rmSync, statSync, openSync, readSync, closeSync } from "node:fs";
import { basename, isAbsolute, join, resolve } from "node:path";
import { checkDatabases, cmp, currentVersion, loginWorks, mongoEval, parse } from "./upgrade.ts";
import { localOrigin, publicOrigin } from "./urls.ts";

export type MongoSource =
  | { kind: "archive"; member: string; gzip: boolean }
  /** member: the .../sharelatex directory; parent: what mongorestore --dir gets. */
  | { kind: "dir"; member: string; parent: string; gzip: boolean };
export type DataSource =
  /** An inner tar of the toolkit data folder (overleaf-runtime: members overleaf/...). */
  | { kind: "tar"; member: string }
  /** member: <prefix>data, the toolkit's data/overleaf/data; root: <prefix> without the slash. */
  | { kind: "dir"; member: string; root: string };
export type ImportPlan = {
  format: "overleaf-runtime" | "toolkit";
  mongo: MongoSource;
  data: DataSource;
  version?: string; // member holding the toolkit version
};
export type PlanResult = { plan: ImportPlan; error?: undefined } | { plan?: undefined; error: string; next: string };

const depth = (p: string) => p.split("/").length;
const shallowest = (xs: string[]) => {
  const sorted = [...new Set(xs)].sort((a, b) => depth(a) - depth(b) || a.localeCompare(b));
  return { pick: sorted[0], tie: sorted.length > 1 && depth(sorted[0]) === depth(sorted[1]) ? sorted[1] : undefined };
};

export const TOOLKIT_EXPORT = [
  "cd overleaf-toolkit && bin/docker-compose stop sharelatex",
  "bin/docker-compose exec -T mongo mongodump --quiet --archive --gzip --db sharelatex > mongo.archive.gz",
  "tar --exclude=data/overleaf/data/compiles --exclude=data/overleaf/data/cache --exclude=data/overleaf/data/output -czf overleaf-export.tar.gz mongo.archive.gz config/version data/overleaf",
].join(" && ");

/**
 * Work out where the Mongo dump and the Overleaf files are, from the member list
 * of a tarball (as `tar -tf` prints it) or the relative paths of a directory.
 */
export function planImport(entries: string[]): PlanResult {
  // "./a/b" and "a/b" are the same file; extraction must use the spelling in the archive.
  const lead = entries.find((e) => e.startsWith("./")) ? "./" : "";
  const files = entries.map((e) => e.replace(/^(\.\/)+/, "")).filter((e) => e && !e.endsWith("/"));
  const howTo = `Make one on the toolkit host: ${TOOLKIT_EXPORT}`;

  // Mongo: an --archive file, else a mongodump --out directory named sharelatex.
  let mongo: MongoSource | undefined;
  const archives = files.filter((f) => /\.archive(\.gz)?$/.test(f));
  if (archives.length) {
    const { pick, tie } = shallowest(archives);
    if (tie) return { error: `Two Mongo dumps at the same level: ${pick} and ${tie}.`, next: "Keep one mongodump archive in the tarball and rerun." };
    mongo = { kind: "archive", member: lead + pick, gzip: pick.endsWith(".gz") };
  } else {
    const dumps = files.map((f) => /^((?:.*\/)?)sharelatex\/[^/]+\.bson(\.gz)?$/.exec(f)).filter((m): m is RegExpExecArray => Boolean(m));
    if (dumps.length) {
      const { pick, tie } = shallowest(dumps.map((m) => `${m[1]}sharelatex`));
      if (tie) return { error: `Two mongodump directories at the same level: ${pick} and ${tie}.`, next: "Keep one dump of the sharelatex database and rerun." };
      const parent = pick.slice(0, -"sharelatex".length).replace(/\/$/, "");
      mongo = { kind: "dir", member: lead + pick, parent: parent || ".", gzip: dumps.some((m) => m[0].startsWith(pick) && m[2]) };
    }
  }
  if (!mongo) {
    const raw = files.some((f) => /(^|\/)(WiredTiger[^/]*|[^/]+\.wt)$/.test(f));
    return {
      error: raw
        ? "This has MongoDB's raw data files (the toolkit's data/mongo) but no mongodump; raw files can't be imported into a different MongoDB."
        : "No Mongo dump found (expected mongo.archive.gz or another *.archive[.gz], or a mongodump directory .../sharelatex/*.bson).",
      next: howTo,
    };
  }

  // Overleaf files: overleaf-runtime's inner tar, else the toolkit's data/overleaf directory.
  let data: DataSource | undefined;
  const inner = files.filter((f) => basename(f) === "overleaf-data.tar");
  if (inner.length) data = { kind: "tar", member: lead + shallowest(inner).pick };
  else {
    const roots = files.map((f) => /^((?:.*?\/)?)data\/(user_files|history|template_files)\//.exec(f)?.[1]).filter((p): p is string => p !== undefined);
    if (roots.length) {
      const { pick, tie } = shallowest(roots);
      if (tie !== undefined) return { error: `Two Overleaf data directories at the same level: ${pick || "./"} and ${tie}.`, next: "Keep only the toolkit's data/overleaf directory and rerun." };
      data = { kind: "dir", member: `${lead}${pick}data`, root: pick.replace(/\/$/, "") };
    }
  }
  if (!data) {
    return {
      error: "No Overleaf files found (expected overleaf-data.tar, or the toolkit's data/overleaf directory with data/user_files, data/history or data/template_files in it).",
      next: howTo,
    };
  }
  const versions = files.filter((f) => f === "version" || f.endsWith("config/version") || f === "overleaf-version");
  const version = versions.length ? lead + shallowest(versions).pick : undefined;
  const format = mongo.kind === "archive" && basename(mongo.member) === "mongo.archive.gz" && data.kind === "tar" ? "overleaf-runtime" : "toolkit";
  return { plan: { format, mongo, data, version } };
}

/** Can a database from Overleaf `source` be started by Overleaf `target`? null when fine. */
export function versionProblem(source: string | undefined, target: string): { error: string; next: string } | { warn: string } | null {
  if (!source) return { warn: "The backup doesn't say which Overleaf version made it (no version file); assuming it is not newer than this install." };
  if (!parse(source)) return { warn: `Unrecognised source version "${source}"; continuing.` };
  if (cmp(source, target) > 0) {
    return { error: `The backup is from Overleaf ${source}, newer than this install (${target}); an older Overleaf can't run a newer database.`, next: `bun run upgrade --to ${source}   (then rerun this import)` };
  }
  const [sm] = parse(source)!;
  const [tm] = parse(target)!;
  if (tm - sm >= 2 || sm < 5) {
    return { error: `The backup is from Overleaf ${source}; this install runs ${target}. Overleaf migrates one major version at a time.`, next: `Upgrade the toolkit to the newest ${tm - 1}.x first (bin/upgrade on the toolkit host), take a new backup, and rerun.` };
  }
  if (sm < tm) return { warn: `The backup is from Overleaf ${source} (${sm}.x); this install runs ${target}. Read the ${tm}.x release notes: https://docs.overleaf.com/on-premises/release-notes/release-notes-${tm}.x.x` };
  return null;
}

// In the sharelatex image, with the overleaf-data volume at /var/lib/overleaf. Unpacks
// stdin into a staging dir inside the volume first, so a bad archive changes nothing;
// then replaces data/ (user files, history, templates) and hands it to www-data.
const DATA_SCRIPT = String.raw`set -euo pipefail
cd /var/lib/overleaf
stage=.toolkit-import
rm -rf "$stage"; mkdir "$stage"; trap 'rm -rf /var/lib/overleaf/.toolkit-import' EXIT
tar -x $ZFLAG -f - -C "$stage" --no-same-owner --warning=no-unknown-keyword ${"$"}{FILTER:+"$FILTER"}
src="$stage/$ROOTREL"
if [ ! -d "$src/data" ]; then src=$(find "$stage" -maxdepth 4 -type d -name data -printf '%h\n' | head -n1); fi
if [ -z "$src" ] || [ ! -d "$src/data" ]; then echo "No data/ directory inside the backup's Overleaf files" >&2; rm -rf "$stage"; exit 3; fi
find /var/lib/overleaf -mindepth 1 -maxdepth 1 ! -name "$stage" -exec rm -rf {} +
mv "$src/data" /var/lib/overleaf/data
rm -rf "$stage"
rm -rf data/compiles data/output data/cache
mkdir -p tmp data/compiles data/output data/cache data/template_files data/history data/user_files
chown -R www-data:www-data /var/lib/overleaf
echo "Overleaf files: $(du -sh data | cut -f1) ($(find data -type f | wc -l) files), owned by www-data"`;

// In the mongo container: unpack a mongodump --out directory from stdin and restore it.
const MONGO_DIR_SCRIPT = String.raw`set -euo pipefail
d=$(mktemp -d); trap 'rm -rf "$d"' EXIT
tar -x $ZFLAG -f - -C "$d" --no-same-owner "$MEMBER"
mongorestore --quiet --drop $GZ --nsInclude 'sharelatex.*' --dir "$d/$PARENT"`;

export type ToolkitCtx = {
  ROOT: string;
  json: boolean;
  readEnv: () => Record<string, string>;
  say: (msg: string) => void;
  fail: (msg: string, next: string) => never;
  /** Take a `bun run backup` of the current install. */
  backup: () => Promise<{ stamp: string; dir: string; restore: string }>;
};

const isGzip = (file: string) => {
  const fd = openSync(file, "r");
  try {
    const b = Buffer.alloc(2);
    readSync(fd, b, 0, 2, 0);
    return b[0] === 0x1f && b[1] === 0x8b;
  } finally {
    closeSync(fd);
  }
};

function walk(dir: string, rel = "", out: string[] = [], max = 6): string[] {
  if (depth(rel || "x") > max) return out;
  for (const n of readdirSync(join(dir, rel))) {
    const p = rel ? `${rel}/${n}` : n;
    const s = statSync(join(dir, p), { throwIfNoEntry: false });
    if (s?.isDirectory()) walk(dir, p, out, max);
    else if (s?.isFile()) out.push(p);
  }
  return out;
}

export async function restoreFromToolkit(args: string[], ctx: ToolkitCtx): Promise<Record<string, unknown>> {
  const { ROOT, json, readEnv, say, fail } = ctx;
  const q = <T extends { quiet(): T }>(p: T) => (json ? p.quiet() : p);
  const i = args.indexOf("--from-toolkit");
  const raw = args[i + 1];
  if (!raw || raw.startsWith("--")) fail("--from-toolkit needs a tarball or directory.", "bun run restore --from-toolkit /path/to/overleaf-<stamp>.tar.gz --yes");
  const candidates = isAbsolute(raw) ? [raw] : [resolve(process.env.INIT_CWD ?? ROOT, raw), resolve(ROOT, raw)];
  const input = candidates.find((c) => existsSync(c));
  if (!input) fail(`No file or directory at ${raw}.`, "Pass the path of the toolkit backup, e.g. bun run restore --from-toolkit ./overleaf-20260101T000000Z.tar.gz --yes");
  const isDir = statSync(input!).isDirectory();
  const gz = !isDir && isGzip(input!);

  // 1. Read the layout (changes nothing).
  let entries: string[];
  if (isDir) entries = walk(input!);
  else {
    const listed = await $`tar -tf ${input!}`.quiet().nothrow();
    if (listed.exitCode !== 0) fail(`${raw} is not a tar archive: ${listed.stderr.toString().trim().split("\n")[0]}`, "Pass the .tar.gz that the toolkit backup produced (or a directory).");
    entries = listed.stdout.toString().split("\n").filter(Boolean);
  }
  const planned = planImport(entries);
  if (!planned.plan) return fail(planned.error, planned.next);
  const plan = planned.plan;
  const readMember = async (m: string) =>
    isDir ? readFileSync(join(input!, m), "utf8") : (await $`tar -xOf ${input!} ${m}`.quiet().text());
  const sourceVersion = plan.version ? (await readMember(plan.version).catch(() => "")).trim().split("\n")[0] || undefined : undefined;
  const env = readEnv();
  if (!env.OVERLEAF_INVITE_TOKEN_SECRET) fail("No .env yet: set up the new install first.", "bun run setup   (or bun run setup --domain <domain>), then rerun this import");
  const target = currentVersion(env);
  say(`Toolkit backup: ${raw} (${plan.format === "overleaf-runtime" ? "overleaf-runtime backup.sh" : "toolkit layout"})`);
  say(`  Mongo dump:     ${plan.mongo.member}${plan.mongo.kind === "dir" ? " (mongodump directory)" : ""}`);
  say(`  Overleaf files: ${plan.data.member}`);
  say(`  Version:        ${sourceVersion ?? "unknown"} -> this install ${target}`);
  const vp = versionProblem(sourceVersion, target);
  if (vp && "error" in vp) fail(vp.error, vp.next);
  if (vp && "warn" in vp) say(`  Note: ${vp.warn}`);

  if (!args.includes("--yes")) {
    fail("Importing replaces every project and user on this install with the toolkit's (a backup of the current data is taken first).", `bun run restore --from-toolkit ${raw} --yes`);
  }

  // 2. Preflight: the stack must be up (the safety backup reads the running containers).
  const base = localOrigin(env);
  const up = await fetch(`${base}/status`).then((r) => r.ok, () => false);
  if (!up) fail("Overleaf is not running, so the current data can't be backed up first.", "bun run up   (then rerun this import)");
  await checkDatabases(target);

  // 3. Safety backup of what is here now.
  const taken = await ctx.backup();
  say(`Backup of the current install: ${taken.dir}  (undo the import with: ${taken.restore})`);

  try {
    // 4. Database: drop sharelatex entirely (no leftovers from this install), restore the dump.
    say("Stopping Overleaf (it flushes pending edits) and restoring the Mongo dump");
    await q($`docker compose stop sharelatex`);
    await mongoEval("db.dropDatabase()");
    const m = plan.mongo;
    if (m.kind === "archive") {
      const flags = ["--quiet", "--archive", ...(m.gzip ? ["--gzip"] : []), "--drop", "--nsInclude", "sharelatex.*"];
      await q(isDir
        ? $`docker compose exec -T mongo mongorestore ${flags} < ${join(input!, m.member)}`
        : $`tar -xOf ${input!} ${m.member} | docker compose exec -T mongo mongorestore ${flags}`);
    } else {
      const e = ["-e", `MEMBER=${m.member}`, "-e", `PARENT=${m.parent}`, "-e", `GZ=${m.gzip ? "--gzip" : ""}`];
      await q(isDir
        ? $`tar -cf - -C ${input!} ${m.member} | docker compose exec -T ${e} -e ZFLAG= mongo bash -c ${MONGO_DIR_SCRIPT}`.env({ ...process.env, COPYFILE_DISABLE: "1" } as Record<string, string>)
        : $`docker compose exec -T ${e} -e ZFLAG=${gz ? "-z" : ""} mongo bash -c ${MONGO_DIR_SCRIPT} < ${input!}`);
    }
    const counts = async () => {
      const [users, projects, migrations] = (await mongoEval("print(db.users.countDocuments() + ' ' + db.projects.countDocuments() + ' ' + db.migrations.countDocuments())")).split(" ").map(Number);
      return { users, projects, migrations };
    };
    const before = await counts();
    if (!before.users && !before.projects) throw new Error("The Mongo dump restored no users and no projects (is it a dump of the sharelatex database?).");
    say(`Restored ${before.users} users, ${before.projects} projects (${before.migrations} migrations recorded by the toolkit)`);
    // A logical dump carries no featureCompatibilityVersion: this mongo keeps its own.
    const mongoVersion = await mongoEval("print(db.version())");
    const fcv = await mongoEval("print(db.adminCommand({getParameter: 1, featureCompatibilityVersion: 1}).featureCompatibilityVersion.version)");
    say(`MongoDB ${mongoVersion}, featureCompatibilityVersion ${fcv}`);
    if (cmp(`${fcv}.0`, "7.0.0") < 0) {
      throw new Error(`featureCompatibilityVersion ${fcv} is below 7.0, which Overleaf 6 refuses. Follow https://docs.overleaf.com/on-premises/maintenance/updating-mongodb to raise it, then rerun.`);
    }
    // Sessions, queued edits and caches in Redis belong to the old data.
    await q($`docker compose exec -T redis redis-cli FLUSHALL`);

    // 5. Files into the overleaf-data volume, owned by www-data.
    say("Copying the Overleaf files into the overleaf-data volume");
    const run = (zflag: string, filter: string, rootrel: string) =>
      ["run", "--rm", "--no-deps", "-T", "-e", `ZFLAG=${zflag}`, "-e", `FILTER=${filter}`, "-e", `ROOTREL=${rootrel}`, "--entrypoint", "bash", "sharelatex", "-c", DATA_SCRIPT];
    const d = plan.data;
    const noAppleDouble = { ...process.env, COPYFILE_DISABLE: "1" } as Record<string, string>;
    if (d.kind === "tar" && isDir) await q($`docker compose ${run("", "", "overleaf")} < ${join(input!, d.member)}`);
    else if (d.kind === "tar") await q($`tar -xOf ${input!} ${d.member} | docker compose ${run("", "", "overleaf")}`);
    else if (isDir) await q($`tar -cf - -C ${input!} ${d.member} | docker compose ${run("", "", d.root)}`.env(noAppleDouble));
    else await q($`docker compose ${run(gz ? "-z" : "", d.member, d.root)} < ${input!}`);

    // 6. Start: the image runs Overleaf's migrations (6.x schema) before it serves /status.
    say("Starting Overleaf; the first start runs the database migrations");
    await q($`docker compose up -d sharelatex`);
    let ready = false;
    for (let t = 0; t < 450 && !ready; t++) {
      ready = await fetch(`${base}/status`).then((r) => r.ok, () => false);
      if (!ready) await Bun.sleep(2000);
    }
    if (!ready) throw new Error("Overleaf did not come up within 15 minutes after the import (see bun run logs sharelatex).");
    // Re-run the image's own migration step: it must succeed and find nothing left to do.
    const recheckSh = 'f=$(ls /etc/my_init.d/*migrations* 2>/dev/null | head -n1); [ -n "$f" ] || { echo "no migration init script"; exit 0; }; [ -f /etc/container_environment.sh ] && . /etc/container_environment.sh; bash "$f"';
    const recheck = await $`docker compose exec -T sharelatex bash -c ${recheckSh}`.quiet().nothrow();
    const recheckOut = (recheck.stdout.toString() + recheck.stderr.toString()).trim();
    if (recheck.exitCode !== 0) throw new Error(`Overleaf's migrations fail on the imported data:\n${recheckOut.split("\n").slice(-15).join("\n")}`);
    const rechecked = !recheckOut.includes("no migration init script");
    const after = await counts();
    if (after.users !== before.users || after.projects !== before.projects) {
      throw new Error(`Counts changed while Overleaf started: ${before.users} users/${before.projects} projects before, ${after.users}/${after.projects} after.`);
    }
    const applied = after.migrations - before.migrations;
    say(`Migrations: ${applied} applied on start (${after.migrations} recorded)${rechecked ? "; re-running the image's migration step succeeded" : ""}`);

    // 7. The admin in .env (used by the CLI and the admin MCP) must exist in the imported data.
    const now = readEnv();
    const email = now.OVERLEAF_EMAIL ?? "";
    const exists = email ? Number(await mongoEval(`print(db.users.countDocuments({email: ${JSON.stringify(email.toLowerCase())}}))`)) > 0 : false;
    const admins = JSON.parse(await mongoEval("print(JSON.stringify(db.users.find({isAdmin: true}, {email: 1}).limit(10).toArray().map(u => u.email)))")) as string[];
    const loginError = exists && now.OVERLEAF_PASSWORD ? await loginWorks(now) : null;
    const signIn = exists && Boolean(now.OVERLEAF_PASSWORD) && loginError === null;
    // Saved MCP sessions and the selected project point at the old data: drop them.
    rmSync(join(ROOT, ".session", "session.json"), { force: true });
    rmSync(join(ROOT, ".session", "state.json"), { force: true });
    const hosted = Boolean(now.OVERLEAF_DOMAIN);
    if (hosted) {
      await $`docker compose exec -T mcp rm -f /data/session.json /data/state.json`.quiet().nothrow();
      await q($`docker compose restart mcp`.nothrow());
    }
    const createAdmin = `docker compose exec sharelatex bash -c 'cd /overleaf/services/web && node modules/server-ce-scripts/scripts/create-user.mjs --admin --email=${email || "you@example.com"}'`;
    let next: string | undefined;
    if (signIn) say(`Admin sign-in as ${email} works; the MCP signs in again by itself (saved sessions were cleared).`);
    else if (exists) {
      next = `Set OVERLEAF_PASSWORD in .env to the password ${email} had on the toolkit instance, then bun run doctor`;
      say(`${email} is in the imported data but the password in .env doesn't sign in (${loginError ?? "no OVERLEAF_PASSWORD"}).\nNext: ${next}`);
    } else {
      next = admins.length
        ? `Put an admin of the toolkit instance in .env (OVERLEAF_EMAIL=${admins[0]} and OVERLEAF_PASSWORD=<its password>), then bun run doctor`
        : `Create an admin: ${createAdmin}, open the printed link to set a password, put it in .env as OVERLEAF_PASSWORD, then bun run doctor`;
      say(
        `The .env admin ${email || "(none)"} is not a user in the imported data, so the CLI and the admin MCP token can't sign in.\n` +
          (admins.length ? `  Admins in the imported data: ${admins.join(", ")}\n` : "") +
          `  Either put one of them in .env (OVERLEAF_EMAIL and OVERLEAF_PASSWORD), or create ${email || "an admin"} in the imported instance:\n` +
          `    ${createAdmin}\n  and open the printed link to set its password (then put it in .env as OVERLEAF_PASSWORD).\nNext: ${next}`,
      );
    }
    const siteUrl = now.OVERLEAF_SITE_URL ?? "";
    say(
      `OVERLEAF_SITE_URL is ${siteUrl || "(unset)"}: it must be the URL people use for this install now (password and invite links use it). ` +
        (hosted ? `Hosted: bun run setup --domain <domain> sets it (${publicOrigin(now)}).` : "Change it in .env, then bun run up."),
    );
    say(`Imported ${after.users} users and ${after.projects} projects from the toolkit (${sourceVersion ?? "unknown version"} -> ${target}).`);
    return {
      from: raw,
      format: plan.format,
      sourceVersion: sourceVersion ?? null,
      targetVersion: target,
      backup: taken.dir,
      restore: taken.restore,
      users: after.users,
      projects: after.projects,
      migrations: { before: before.migrations, after: after.migrations, applied, rechecked },
      mongo: { version: mongoVersion, featureCompatibilityVersion: fcv },
      admin: { email: email || null, exists, signIn, admins },
      siteUrl,
      ...(next ? { next } : {}),
    };
  } catch (err) {
    // Leave Overleaf running so the backup can be restored, and say how.
    await $`docker compose up -d sharelatex`.quiet().nothrow();
    const e = err as { stderr?: Buffer; message?: string };
    return fail(`Import failed: ${e.stderr?.toString().trim() || e.message || String(err)}`, taken.restore);
  }
}
