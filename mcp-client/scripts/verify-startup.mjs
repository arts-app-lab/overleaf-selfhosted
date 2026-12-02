import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const ROOT = path.resolve(fileURLToPath(import.meta.url), "../..");
const ENTRY = process.env.OVERLEAF_MCP_ENTRY ?? path.join(ROOT, "src", "index.ts");

// Every tool registered in src/tools/*.ts. Keep in sync: the check below also
// fails on a registered tool missing from this list.
const EXPECTED = [
  // projects.ts
  "overleaf_status",
  "overleaf_set_session",
  "overleaf_project_url",
  "overleaf_list_projects",
  "overleaf_select_project",
  "overleaf_current_project",
  "overleaf_create_project",
  "overleaf_rename_project",
  "overleaf_delete_project",
  "overleaf_download_project",
  "overleaf_invite_collaborator",
  // files.ts
  "overleaf_list_files",
  "overleaf_read_file",
  "overleaf_read_image",
  "overleaf_download_file",
  "overleaf_grep",
  // editing.ts
  "overleaf_write_file",
  "overleaf_edit_file",
  "overleaf_upload_file",
  "overleaf_create_folder",
  "overleaf_rename",
  "overleaf_move",
  "overleaf_delete",
  // history.ts
  "overleaf_history",
  "overleaf_file_at_version",
  "overleaf_diff",
  "overleaf_restore_file",
  // compile.ts
  "overleaf_compile",
  "overleaf_compile_log",
  "overleaf_check",
  "overleaf_download_pdf",
  "overleaf_word_count",
  // zotero.ts
  "zotero_link",
  "zotero_unlink",
  "zotero_status",
  "zotero_sync_now",
  "zotero_search",
  "zotero_cite",
];

// Removed tools that must not come back (old clients may still list them).
const REMOVED = ["overleaf_ai_detect", "overleaf_detectors", "overleaf_plagiarism_check"];

let failures = 0;

function check(label, condition, detail = "") {
  if (condition) {
    console.log(`PASS  ${label}`);
  } else {
    failures += 1;
    console.log(`FAIL  ${label}${detail ? ` :: ${detail}` : ""}`);
  }
}

const transport = new StdioClientTransport({
  command: "bun",
  args: [ENTRY],
  env: {
    ...process.env,
    OVERLEAF_HOME_DIR: path.join(os.tmpdir(), `overleaf-ci-${Date.now()}`),
  },
});

const client = new Client({ name: "overleaf-ci", version: "1.0.0" });
await client.connect(transport);

const { tools } = await client.listTools();
const names = tools.map((t) => t.name);

check("server starts and completes the MCP handshake", tools.length > 0, `${tools.length} tools`);

for (const name of EXPECTED) {
  check(`exposes ${name}`, names.includes(name));
}
for (const name of REMOVED) {
  check(`does not expose removed ${name}`, !names.includes(name));
}
const unlisted = names.filter((n) => !EXPECTED.includes(n));
check("every registered tool is in EXPECTED", unlisted.length === 0, unlisted.join(", "));

check(
  "every tool has a description",
  tools.every((t) => typeof t.description === "string" && t.description.length > 0),
);

const status = await client.callTool({ name: "overleaf_status", arguments: {} });
const statusText = (status.content ?? [])
  .filter((c) => c.type === "text")
  .map((c) => c.text)
  .join("\n");
check(
  "reports a missing session instead of crashing",
  statusText.includes("No session"),
  statusText.slice(0, 120),
);

const read = await client.callTool({
  name: "overleaf_read_file",
  arguments: { filePath: "main.tex" },
});
check("unauthenticated read returns an error result", read.isError === true);

const destructive = await client.callTool({
  name: "overleaf_delete",
  arguments: { filePath: "main.tex", confirm: false },
});
check("delete refuses without confirm", destructive.isError === true);

await client.close();

console.log(failures === 0 ? "\nAll startup checks passed" : `\n${failures} check(s) failed`);
process.exit(failures === 0 ? 0 : 1);
