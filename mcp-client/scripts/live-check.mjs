// Live end-to-end check against the self-hosted stack: npm run live-check (from mcp-client).
// project, write a document that needs tikz/booktabs/biblatex-free extras,
// compile, rename, zip, invite a non-user, trash. Exits non-zero on failure.
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import fs from "node:fs";

import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";
const root = process.argv[2] ?? path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const transport = new StdioClientTransport({
  command: "bun",
  args: [`${root}/mcp-client/src/index.ts`],
  cwd: root,
  env: { ...process.env, OVERLEAF_BASE_URL: process.env.OVERLEAF_BASE_URL ?? "http://127.0.0.1:8600", OVERLEAF_HOME_DIR: ".session" },
});
const client = new Client({ name: "live-check", version: "0" });
await client.connect(transport);
let failed = 0;
const call = async (name, args = {}) => {
  const r = await client.callTool({ name, arguments: args });
  const t = r.content.map((c) => c.text ?? "").join("\n");
  return { ok: !r.isError, text: t };
};
const check = (label, cond, detail = "") => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}${cond ? "" : "  " + detail}`); if (!cond) failed++; };

const name = `live-check-${Date.now()}`;
let r = await call("overleaf_create_project", { name });
check("create project", r.ok && /Created/.test(r.text), r.text);
const id = /\(([0-9a-f]{24})\)/.exec(r.text)?.[1];

const tex = String.raw`\documentclass{article}
\usepackage{booktabs,tikz,siunitx,cleveref,microtype,xcolor,enumitem,listings,subcaption}
\usetikzlibrary{arrows.meta}
\begin{document}
\section{Table}\label{sec:t}
\begin{table}[h]\centering\begin{tabular}{lr}\toprule A & \SI{3.2}{\metre}\\\midrule B & 4\\\bottomrule\end{tabular}\caption{T}\label{tab:t}\end{table}
\begin{tikzpicture}\draw[-{Stealth}, red] (0,0) -- (2,1);\end{tikzpicture}
See \cref{tab:t} in \cref{sec:t}.
\end{document}
`;
r = await call("overleaf_write_file", { filePath: "main.tex", content: tex, projectId: id });
check("write main.tex", r.ok, r.text);
r = await call("overleaf_compile", { projectId: id, refresh: true });
check("compile with tikz/booktabs/siunitx/cleveref", r.ok && /status: success/.test(r.text) && /0 error/.test(r.text), r.text.slice(0, 400));
if (!/0 error/.test(r.text)) { const l = await call("overleaf_compile_log", { projectId: id, severity: "error" }); console.log(l.text.slice(0, 1200)); }

r = await call("overleaf_rename_project", { name: `${name}-renamed`, projectId: id });
check("rename project", r.ok && /Renamed/.test(r.text), r.text);
const zip = path.join(os.tmpdir(), `${name}.zip`);
r = await call("overleaf_download_project", { destPath: zip, projectId: id });
check("download zip", r.ok && fs.existsSync(zip) && fs.statSync(zip).size > 100, r.text);
r = await call("overleaf_invite_collaborator", { email: "nobody@overleaf.example", privileges: "readOnly", projectId: id });
check("invite non-user is reported, not thrown", r.ok && /(no account|Invited|did not create)/.test(r.text), r.text);
r = await call("overleaf_delete_project", { projectId: id, confirm: false });
check("delete refuses without confirm", r.ok && /Refused/.test(r.text), r.text);
r = await call("overleaf_delete_project", { projectId: id, confirm: true });
check("trash project", r.ok && /trash/.test(r.text), r.text);

// session renewal: corrupt the stored cookie and expect a request to still succeed
const sess = JSON.parse(fs.readFileSync(`${root}/.session/session.json`, "utf8"));
for (const c of sess.cookies) c.value = "s%3Abogus.bogus";
fs.writeFileSync(`${root}/.session/session.json`, JSON.stringify(sess, null, 2));
r = await call("overleaf_list_projects", {});
check("auto re-login after a dead cookie", r.ok && /project\(s\) on/.test(r.text), r.text.slice(0, 300));
const after = JSON.parse(fs.readFileSync(`${root}/.session/session.json`, "utf8"));
check("fresh cookie was saved", after.cookies.some((c) => !/bogus/.test(c.value)));

await client.close();
console.log(failed ? `${failed} FAILED` : "ALL PASSED");
process.exit(failed ? 1 : 0);
