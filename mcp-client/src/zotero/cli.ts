// zotero:* tasks. Thin client over the zotero_* MCP tools so one process owns the links:
//   hosted: run inside the mcp container (bun run zotero:* does `docker compose exec`),
//           talks to the running server on 127.0.0.1 with MCP_TOKEN.
//   local:  spawns the stdio server (src/index.ts) for the duration of the command.
// Non-interactive: every input is a flag or stdin. --json prints machine-readable output.
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { KEY_URL } from "./api.js";

const USAGE = `usage:
  bun run zotero:link --project <name|id> --api-key-stdin [--group <id>] [--collection <name|key>] [--file zotero.bib] [--format bibtex|biblatex] [--json]
  bun run zotero:status [--project <name|id>] [--json]
  bun run zotero:sync [--project <name|id>] [--force] [--json]
  bun run zotero:unlink --project <name|id> [--json]
Zotero API key: ${KEY_URL} (read-only library access is enough). Pipe it in, e.g.
  printf '%s' "$ZOTERO_KEY" | bun run zotero:link --project "My thesis" --api-key-stdin`;

const [cmd, ...args] = process.argv.slice(2);
const json = args.includes("--json");

function flag(name: string): string | undefined {
  const i = args.indexOf(`--${name}`);
  if (i === -1) return undefined;
  const v = args[i + 1];
  if (!v || v.startsWith("--")) fail(`--${name} needs a value.\n${USAGE}`);
  return v;
}

function fail(message: string, code = 1): never {
  if (json) process.stdout.write(`${JSON.stringify({ ok: false, error: message })}\n`);
  else process.stderr.write(`${message}\n`);
  process.exit(code);
}

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const c of process.stdin) chunks.push(c as Buffer);
  return Buffer.concat(chunks).toString("utf8").trim();
}

async function promptLine(question: string): Promise<string> {
  process.stderr.write(question);
  for await (const c of process.stdin) return String(c).split("\n")[0]?.trim() ?? "";
  return "";
}

async function apiKey(): Promise<string> {
  if (args.includes("--api-key-stdin")) {
    const k = await readStdin();
    if (!k) fail(`--api-key-stdin got nothing on stdin. Pipe the key in: printf '%s' "$ZOTERO_KEY" | bun run zotero:link ... --api-key-stdin`);
    return k;
  }
  if (process.env.ZOTERO_API_KEY) return process.env.ZOTERO_API_KEY;
  if (process.stdin.isTTY && !json) return await promptLine(`Zotero API key (create one at ${KEY_URL}): `);
  fail(`No Zotero API key. Pass --api-key-stdin and pipe the key in (create one at ${KEY_URL}, read-only is enough).\n${USAGE}`);
}

async function connect(): Promise<Client> {
  const client = new Client({ name: "zotero-cli", version: "1" });
  const token = process.env.MCP_TOKEN;
  if (token && !process.env.ZOTERO_CLI_STDIO) {
    const url = new URL(`http://127.0.0.1:${process.env.MCP_PORT ?? 8765}/mcp`);
    await client.connect(new StreamableHTTPClientTransport(url, { requestInit: { headers: { Authorization: `Bearer ${token}` } } }));
  } else {
    const entry = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "index.ts");
    const env = Object.fromEntries(Object.entries(process.env).filter((e): e is [string, string] => e[1] !== undefined));
    await client.connect(new StdioClientTransport({ command: process.execPath, args: [entry], env, stderr: "ignore" }));
  }
  return client;
}

async function main(): Promise<void> {
  let tool: string;
  let toolArgs: Record<string, unknown>;
  const project = flag("project");
  switch (cmd) {
    case "link": {
      if (!project) fail(`--project is required (project name or id; bun run zotero:status lists links).\n${USAGE}`);
      const group = flag("group");
      if (group && !/^\d+$/.test(group)) fail(`--group takes the numeric group id from the group's zotero.org URL (got "${group}").`);
      const format = flag("format");
      if (format && format !== "bibtex" && format !== "biblatex") fail(`--format must be bibtex or biblatex.`);
      tool = "zotero_link";
      toolArgs = { apiKey: await apiKey(), projectId: project, library: group ? `group:${group}` : "user", collection: flag("collection"), file: flag("file"), format };
      break;
    }
    case "unlink":
      if (!project) fail(`--project is required.\n${USAGE}`);
      tool = "zotero_unlink";
      toolArgs = { projectId: project };
      break;
    case "status":
      tool = "zotero_status";
      toolArgs = { projectId: project };
      break;
    case "sync":
      tool = "zotero_sync_now";
      toolArgs = { projectId: project, force: args.includes("--force") };
      break;
    default:
      fail(USAGE);
  }

  let client: Client;
  try {
    client = await connect();
  } catch (err) {
    fail(`Could not reach the MCP server (${err instanceof Error ? err.message : String(err)}). Check it is running: bun run status, then bun run logs mcp.`);
  }
  const r = (await client.callTool({ name: tool, arguments: toolArgs })) as {
    isError?: boolean;
    content: { type: string; text?: string }[];
    structuredContent?: Record<string, unknown>;
  };
  await client.close();
  const text = r.content.map((c) => c.text ?? "").join("\n");
  if (r.isError) fail(text);
  if (json) process.stdout.write(`${JSON.stringify({ ok: true, ...(r.structuredContent ?? { message: text }) }, null, 2)}\n`);
  else process.stdout.write(`${text}\n`);
  const results = (r.structuredContent?.results ?? []) as { mode?: string }[];
  if (results.some((x) => x.mode === "error")) process.exit(1);
}

await main();
