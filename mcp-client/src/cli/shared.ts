import { spawnSync } from "node:child_process";
import fsp from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { SessionStore } from "../auth/session.js";
import { OverleafClient } from "../overleaf/client.js";
import { Workspace } from "../overleaf/workspace.js";
import type { SessionTools } from "./types.js";

export const ROOT = path.resolve(fileURLToPath(import.meta.url), "../../..");
export const ENTRY = path.join(ROOT, "dist", "index.js");
export const REGISTER_COMMAND = `claude mcp add overleaf -s user -- node "${ENTRY}"`;

/**
 * Runs a fixed command without a shell, so no argument is ever parsed as shell syntax.
 * On Windows, npm, npx and claude are .cmd shims that only cmd.exe can start, so they go
 * through it explicitly; every command here is a literal from this file, never user input.
 */
function run(command: string, args: string[], stdio: "inherit" | "ignore"): boolean {
  const [file, argv] =
    process.platform === "win32" ? ["cmd.exe", ["/d", "/c", command, ...args]] : [command, args];
  return spawnSync(file, argv, { cwd: ROOT, stdio }).status === 0;
}

export function runCommand(command: string, args: string[]): boolean {
  return run(command, args, "inherit");
}

export function runQuiet(command: string, args: string[]): boolean {
  return run(command, args, "ignore");
}

export async function exists(target: string): Promise<boolean> {
  try {
    await fsp.access(target);
    return true;
  } catch {
    return false;
  }
}

export async function dependenciesInstalled(): Promise<boolean> {
  return await exists(path.join(ROOT, "node_modules", "@modelcontextprotocol"));
}

export async function openSession(): Promise<SessionTools> {
  const store = new SessionStore();
  await store.load();
  const client = new OverleafClient(store);
  return { store, client, workspace: new Workspace(client) };
}

export async function sessionWorks(): Promise<boolean> {
  const store = new SessionStore();
  const found = await store.load();
  if (!found || !store.hasSessionCookie()) return false;
  try {
    await new OverleafClient(store).listProjects();
    return true;
  } catch {
    return false;
  }
}

export function claudeAvailable(): boolean {
  return runQuiet("claude", ["--version"]);
}

export function claudeAlreadyRegistered(): boolean {
  return runQuiet("claude", ["mcp", "get", "overleaf"]);
}

export function registerWithClaude(): boolean {
  return runCommand("claude", ["mcp", "add", "overleaf", "-s", "user", "--", "node", ENTRY]);
}
