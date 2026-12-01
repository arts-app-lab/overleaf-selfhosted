// bun run extension:build [--json]
// Builds extension/dist/chrome and extension/dist/firefox (unpacked).
import { cpSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { iconPng } from "./icons";
import { DIST, ROOT, done, fail, version } from "./lib";
import { TARGETS, manifest } from "./manifest";

export async function build(): Promise<{ version: string; dirs: Record<string, string> }> {
  const v = version();
  const out = join(DIST, "build");
  rmSync(out, { recursive: true, force: true });
  const r = await Bun.build({
    entrypoints: ["background", "content", "page", "options"].map((n) => join(ROOT, "src", `${n}.ts`)),
    outdir: out,
    target: "browser",
    format: "iife",
    minify: false,
    sourcemap: "none",
  });
  if (!r.success) throw new Error(r.logs.map(String).join("\n"));
  const dirs: Record<string, string> = {};
  for (const t of TARGETS) {
    const dir = join(DIST, t);
    rmSync(dir, { recursive: true, force: true });
    mkdirSync(join(dir, "icons"), { recursive: true });
    cpSync(out, dir, { recursive: true });
    cpSync(join(ROOT, "static"), dir, { recursive: true });
    for (const s of [16, 32, 48, 128]) writeFileSync(join(dir, "icons", `${s}.png`), iconPng(s));
    writeFileSync(join(dir, "manifest.json"), JSON.stringify(manifest(t, v), null, 2) + "\n");
    dirs[t] = dir;
  }
  rmSync(out, { recursive: true, force: true });
  return { version: v, dirs };
}

if (import.meta.main) {
  try {
    const r = await build();
    done(
      r,
      `\u2713 Built extension v${r.version}\n  Chrome/Edge (Load unpacked): ${r.dirs.chrome}\n  Firefox (about:debugging \u2192 Load Temporary Add-on \u2192 manifest.json): ${r.dirs.firefox}/manifest.json\n  Zips: bun run extension:zip`,
    );
  } catch (e) {
    fail(`Build failed: ${(e as Error).message}`, "run `bun install --cwd extension` and retry `bun run extension:build`");
  }
}
