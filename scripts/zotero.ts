// zotero:link / zotero:status / zotero:sync / zotero:unlink. The work happens in
// mcp-client/src/zotero/cli.ts: inside the mcp container when hosted (that process owns
// the links and the background sync), or against a short-lived stdio server locally.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "..");

function env(): Record<string, string> {
  const out: Record<string, string> = {};
  const file = join(ROOT, ".env");
  if (!existsSync(file)) return out;
  for (const line of readFileSync(file, "utf8").split("\n")) {
    const m = /^([A-Z0-9_]+)=(.*)$/.exec(line.trim());
    if (m) out[m[1]] = m[2];
  }
  return out;
}

async function run(sub: string, args: string[]): Promise<void> {
  const e = env();
  if (!e.OVERLEAF_INVITE_TOKEN_SECRET) {
    console.error("No .env yet. Run: bun run setup");
    process.exit(1);
  }
  const cmd = e.OVERLEAF_DOMAIN
    ? ["docker", "compose", "exec", "-T", "mcp", "bun", "src/zotero/cli.ts", sub, ...args]
    : [process.execPath, join(ROOT, "mcp-client/src/zotero/cli.ts"), sub, ...args];
  const local = {
    OVERLEAF_HOME_DIR: join(ROOT, ".session"),
    OVERLEAF_BASE_URL: `http://127.0.0.1:${e.OVERLEAF_PORT ?? "8600"}`,
    OVERLEAF_EMAIL: e.OVERLEAF_EMAIL ?? "",
    OVERLEAF_PASSWORD: e.OVERLEAF_PASSWORD ?? "",
    ...(e.ZOTERO_SECRET ? { ZOTERO_SECRET: e.ZOTERO_SECRET } : {}),
    ...(e.ZOTERO_API_BASE ? { ZOTERO_API_BASE: e.ZOTERO_API_BASE } : {}),
    MCP_TOKEN: "",
  };
  const proc = Bun.spawn(cmd, {
    cwd: ROOT,
    stdin: "inherit",
    stdout: "inherit",
    stderr: "inherit",
    env: e.OVERLEAF_DOMAIN ? process.env : { ...process.env, ...local },
  });
  const code = await proc.exited;
  if (code !== 0 && e.OVERLEAF_DOMAIN && !args.includes("--json")) {
    console.error("(If the mcp container is not running: bun run up, then bun run logs mcp.)");
  }
  process.exit(code);
}

export const zoteroTasks: Record<string, (args: string[]) => Promise<void>> = {
  "zotero:link": (a) => run("link", a),
  "zotero:status": (a) => run("status", a),
  "zotero:sync": (a) => run("sync", a),
  "zotero:unlink": (a) => run("unlink", a),
};
