// Bun loads .env into process.env at startup. Tasks rewrite .env and then run
// `docker compose`, which prefers the inherited environment over the .env file, so
// the stale values would win (e.g. a new OVERLEAF_SITE_URL or MCP_TOKEN never
// reaching the containers). Drop every variable that came from .env so compose and
// child processes read the file. Import this first.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

export function scrubDotenv(root: string, env: Record<string, string | undefined> = process.env): string[] {
  const file = join(root, ".env");
  if (!existsSync(file)) return [];
  const dropped: string[] = [];
  for (const line of readFileSync(file, "utf8").split("\n")) {
    const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=(.*)$/.exec(line);
    if (!m) continue;
    const [, key, raw] = m;
    const value = raw.trim().replace(/^(['"])(.*)\1$/, "$2");
    if (env[key] !== undefined && env[key] === value) {
      delete env[key];
      dropped.push(key);
    }
  }
  return dropped;
}

scrubDotenv(join(import.meta.dir, ".."));
