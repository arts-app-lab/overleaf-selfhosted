import { expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { scrubDotenv } from "./env-scrub.ts";

test("drops variables whose value came from .env, keeps real overrides", () => {
  const dir = mkdtempSync(join(tmpdir(), "scrub-"));
  writeFileSync(join(dir, ".env"), "OVERLEAF_SITE_URL=https://localhost\nMCP_TOKEN=\"abc\"\nOVERLEAF_PORT=8600\n# c\n");
  const env: Record<string, string | undefined> = { OVERLEAF_SITE_URL: "https://localhost", MCP_TOKEN: "abc", OVERLEAF_PORT: "9999", PATH: "/bin" };
  expect(scrubDotenv(dir, env).sort()).toEqual(["MCP_TOKEN", "OVERLEAF_SITE_URL"]);
  expect(env).toEqual({ OVERLEAF_PORT: "9999", PATH: "/bin" });
});
