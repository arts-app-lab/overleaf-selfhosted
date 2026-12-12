// Offline: every tool declares all four MCP annotation hints as booleans, and the
// hints that hosts act on (read-only vs destructive) are consistent.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { AppContext } from "../context.js";
import { registerTools } from "../tools/index.js";
import { check, report } from "./shared-checks.js";

const HINTS = ["readOnlyHint", "destructiveHint", "idempotentHint", "openWorldHint"] as const;
const MUST_BE_DESTRUCTIVE = [
  "overleaf_delete",
  "overleaf_delete_project",
  "overleaf_write_file",
  "overleaf_edit_file",
  "overleaf_restore_file",
  "zotero_unlink",
];

const home = fs.mkdtempSync(path.join(os.tmpdir(), "overleaf-annotations-"));
const server = new McpServer({ name: "annotations-check", version: "0" });
registerTools(server, new AppContext({ homeDir: home }));
const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
await server.connect(serverSide);
const client = new Client({ name: "annotations-check", version: "0" });
await client.connect(clientSide);

const { tools } = await client.listTools();
check("tools are listed", tools.length > 0, `${tools.length}`);
for (const tool of tools) {
  const a = (tool.annotations ?? {}) as Record<string, unknown>;
  const missing = HINTS.filter((h) => typeof a[h] !== "boolean");
  check(`${tool.name} declares all four hints`, missing.length === 0, `missing ${missing.join(", ")}`);
  check(`${tool.name} is not both read-only and destructive`, !(a.readOnlyHint && a.destructiveHint));
}
for (const name of MUST_BE_DESTRUCTIVE) {
  const tool = tools.find((t) => t.name === name);
  check(`${name} is marked destructive`, tool?.annotations?.destructiveHint === true);
}

await client.close();
fs.rmSync(home, { recursive: true, force: true });
report();
