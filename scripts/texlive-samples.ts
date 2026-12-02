// Compiles docker/samples/*.tex inside an Overleaf image to prove its TeX Live set
// covers typical documents. CI runs it against each freshly built image.
//   bun run test:texlive [image] [--json]   (default image: the one docker compose would run)
// A sample's engines come from a "% !engine: xelatex lualatex" line (default pdflatex).
// Non-interactive. Exit code 0 = every sample compiled. --json prints
// {"image", "ok", "results": [{file, engine, ok, seconds, errors}], "missing", "next"}.
import "./env-scrub.ts";
import { $ } from "bun";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "..");
$.cwd(ROOT);
const args = process.argv.slice(2);
const json = args.includes("--json");
const positional = args.filter((a) => !a.startsWith("--"));

async function composeImage(): Promise<string> {
  const cfg = await $`docker compose config --format json`
    .env({ ...process.env, OVERLEAF_INVITE_TOKEN_SECRET: "x", MCP_TOKEN: "x" })
    .quiet()
    .json();
  return cfg.services.sharelatex.image as string;
}

// Runs inside the image. One TSV line per compile: RESULT <file> <engine> <ok|fail> <seconds>,
// followed by ERR <text> lines with the LaTeX error context for failures.
const script = String.raw`
set -u
mkdir /work && cd /work && tar -xf - 2>/dev/null
for tex in *.tex; do
  engines=$(sed -n 's/^% !engine: *//p' "$tex" | head -1)
  for engine in ${"${engines:-pdflatex}"}; do
    case $engine in pdflatex) flag=-pdf ;; xelatex) flag=-pdfxe ;; lualatex) flag=-pdflua ;; esac
    name="${"${tex%.tex}"}-$engine"
    start=$(date +%s)
    if latexmk $flag -interaction=nonstopmode -halt-on-error -jobname="$name" "$tex" >/dev/null 2>&1; then r=ok; else r=fail; fi
    printf 'RESULT\t%s\t%s\t%s\t%s\n' "$tex" "$engine" "$r" "$(( $(date +%s) - start ))"
    [ $r = fail ] && grep -A3 -E "^! " "$name.log" 2>/dev/null | head -20 | sed 's/^/ERR\t/'
  done
done
true
`;

type Result = { file: string; engine: string; ok: boolean; seconds: number; errors: string[] };

const image = positional[0] ?? (await composeImage());
if (!json) console.log(`Compiling docker/samples in ${image}`);
// Samples go in over stdin, so this works with remote Docker hosts and without bind-mount sharing.
const tar = `tar --no-xattrs -C ${JSON.stringify(join(ROOT, "docker/samples"))} -cf - .`;
const res = await $`sh -c ${tar} | docker run --rm -i --platform linux/amd64 --entrypoint bash ${image} -c ${script}`
  .env({ ...process.env, COPYFILE_DISABLE: "1" })
  .quiet()
  .nothrow();

const results: Result[] = [];
for (const line of res.stdout.toString().split("\n")) {
  const [tag, ...f] = line.split("\t");
  if (tag === "RESULT") results.push({ file: f[0], engine: f[1], ok: f[2] === "ok", seconds: Number(f[3]), errors: [] });
  else if (tag === "ERR" && results.length) results[results.length - 1].errors.push(f.join("\t"));
}

const missing = [...new Set(results.flatMap((r) => r.errors.join("\n").match(/File `[^']+' not found/g) ?? []))].map((m) => m.slice(6, -11));
const ok = res.exitCode === 0 && results.length > 0 && results.every((r) => r.ok);
const next = ok
  ? null
  : results.length === 0
    ? `No sample ran. Check the image exists (docker image inspect ${image}) and Docker is running. stderr: ${res.stderr.toString().trim().slice(-500)}`
    : missing.length
      ? `Missing files: ${missing.join(", ")}. Add the TeX Live package that provides each to docker/texlive/lean.txt (bun run texlive ${missing[0]} on a running stack names and installs it), rebuild, rerun.`
      : "Read the errors above, fix the sample or the package list in docker/texlive/, rebuild, rerun.";

if (json) {
  console.log(JSON.stringify({ image, ok, results, missing, next }, null, 2));
} else {
  for (const r of results) {
    console.log(`${r.ok ? "ok  " : "FAIL"}  ${r.file} (${r.engine}${r.ok ? `, ${r.seconds}s` : ""})`);
    for (const e of r.errors) console.log(`        ${e}`);
  }
  if (next) console.error(`\nNext step: ${next}`);
}
process.exit(ok ? 0 : 1);
