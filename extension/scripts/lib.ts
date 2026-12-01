// Shared helpers for the extension's bun tasks: --json output and clear
// next steps on failure. Every task is non-interactive.
import { join } from "node:path";

export const ROOT = join(import.meta.dir, "..");
export const DIST = join(ROOT, "dist");
export const JSON_OUT = process.argv.includes("--json");

export function version(): string {
  return require(join(ROOT, "package.json")).version as string;
}

export function done(result: Record<string, unknown>, human: string): void {
  if (JSON_OUT) console.log(JSON.stringify({ ok: true, ...result }, null, 2));
  else console.log(human);
}

export function fail(error: string, next: string, extra: Record<string, unknown> = {}): never {
  if (JSON_OUT) console.log(JSON.stringify({ ok: false, error, next, ...extra }, null, 2));
  else console.error(`\u2717 ${error}\n  Next step: ${next}`);
  process.exit(1);
}
