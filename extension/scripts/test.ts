// bun run extension:test [--unit | --e2e | --real] [--json]
// --real: the packed extension against a running hosted stack (CI e2e job).
// typecheck + unit tests (bun test) + browser tests (Playwright, headless
// Chromium): a real CodeMirror 6 editor with a mocked /mcp/zotero API, and the
// packed Chrome extension loaded end to end.
import { existsSync } from "node:fs";
import { join } from "node:path";
import { JSON_OUT, ROOT, done, fail } from "./lib";

const only = process.argv.includes("--real")
  ? "real"
  : process.argv.includes("--unit")
    ? "unit"
    : process.argv.includes("--e2e")
      ? "e2e"
      : "all";

interface Step {
  name: string;
  cmd: string[];
  next: string;
}

const steps: Step[] = [];
if (!existsSync(join(ROOT, "node_modules"))) {
  fail("extension dependencies are not installed", "bun install --cwd extension");
}
if (only === "real") {
  steps.push({
    name: "real",
    cmd: ["bun", "test", "--timeout", "180000", "./tests/real/real-overleaf.e2e.ts"],
    next: "needs a running hosted stack with the mock Zotero wired in: add ZOTERO_API_BASE=http://host.docker.internal:8791 and ZOTERO_STREAM_URL=off to .env, run `bun run setup --domain localhost`, then retry; also `bun install` at the repo root and `cd extension && bunx playwright install chromium`",
  });
}
if (only === "unit" || only === "all") {
  steps.push({ name: "typecheck", cmd: ["bunx", "tsc", "--noEmit"], next: "fix the TypeScript errors above, then rerun `bun run extension:test`" });
  steps.push({ name: "unit", cmd: ["bun", "test", "./tests/"], next: "fix the failing unit tests above (extension/tests/*.test.ts)" });
}
if (only === "e2e" || only === "all") {
  steps.push({
    name: "e2e",
    cmd: ["bun", "test", "--timeout", "30000", "./tests/e2e/editor.e2e.ts"],
    next: "if Chromium is missing: `cd extension && bunx playwright install chromium chromium-headless-shell` (Linux: add --with-deps); otherwise see the failure above (extension/tests/e2e/editor.e2e.ts)",
  });
  steps.push({
    name: "packed",
    cmd: ["bun", "test", "--timeout", "60000", "./tests/e2e/packed.e2e.ts"],
    next: "if Chromium is missing: `cd extension && bunx playwright install chromium` (Linux: add --with-deps); otherwise see the failure above (extension/tests/e2e/packed.e2e.ts)",
  });
}

const results: { name: string; ok: boolean; ms: number; output?: string }[] = [];
for (const s of steps) {
  const t0 = performance.now();
  if (!JSON_OUT) console.log(`• ${s.name}: ${s.cmd.join(" ")}`);
  const p = Bun.spawn(s.cmd, { cwd: ROOT, stdout: "pipe", stderr: "pipe", env: { ...process.env, FORCE_COLOR: "0" } });
  const [out, err] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()]);
  const code = await p.exited;
  // Drop Chromium's own log noise.
  const text = (out + err)
    .split("\n")
    .filter((l) => !/^\[pid=\d+\]/.test(l))
    .join("\n")
    .trim();
  const ok = code === 0;
  results.push({ name: s.name, ok, ms: Math.round(performance.now() - t0), ...(ok ? {} : { output: text.slice(-6000) }) });
  if (!JSON_OUT) {
    const summary = text.split("\n").filter((l) => /^\s*\d+ (pass|fail)$/.test(l)).join(", ");
    for (const l of text.split("\n")) if (ok && /^INFO /.test(l)) console.log(`  ${l}`);
    console.log(ok ? `  ✓ ${summary || "ok"}` : text);
  }
  if (!ok) fail(`extension ${s.name} failed`, s.next, { steps: results });
}
done({ steps: results }, `✓ extension tests passed (${results.map((r) => r.name).join(", ")})`);
