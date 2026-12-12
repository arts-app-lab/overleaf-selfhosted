import { z } from "zod";
import { KEY_URL } from "../zotero/api.js";
import { zoteroService, type LinkStatus, type SyncResult } from "../zotero/service.js";
import { guard } from "./registry.js";
import type { ToolModule, ToolResult } from "./types.js";

/** Human text plus the same data as structuredContent (the zotero:* CLI prints that with --json). */
function result(textValue: string, data: Record<string, unknown>): ToolResult {
  return { content: [{ type: "text", text: textValue }], structuredContent: data };
}

function describe(s: LinkStatus | SyncResult): string {
  const lines = [
    `${s.projectName ?? s.projectId} (${s.projectId}) -> ${s.file}`,
    `  library ${s.library}${s.collection ? `, collection ${s.collection}` : ", whole library"}, ${s.format}`,
    `  ${s.items} items, library version ${s.version}, last sync ${s.lastSync ?? "never"}${"wrote" in s ? (s.wrote ? ", file updated" : ", file unchanged") : ""}`,
  ];
  if (s.lastError) lines.push(`  ERROR: ${s.lastError}`);
  return lines.join("\n");
}

export const registerZoteroTools: ToolModule = (server, ctx) => {
  const svc = () => zoteroService(ctx);
  const project = z.string().optional().describe("Overleaf project id or exact name. Defaults to the selected project.");

  server.registerTool(
    "zotero_link",
    {
      title: "Link a Zotero library to a project",
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
      description:
        `Keep a .bib file (default zotero.bib) in an Overleaf project continuously in sync with the user's Zotero library or one collection, so \\cite{ autocompletes every item. ` +
        `Needs a Zotero API key: the user creates one at ${KEY_URL} with "Allow library access" (read-only is enough; for a group library also allow read access to that group). ` +
        `Never ask the user to paste the key into chat if they can run "bun run zotero:link --project <name> --api-key-stdin" instead. ` +
        `Better BibTeX pinned keys (extra field "Citation Key: ...") are used as citation keys. Only the target file is ever written; it is overwritten on every change. ` +
        `The signed-in Overleaf account (your own over OAuth; the admin with the MCP token) must own the project or be a collaborator with edit access. Re-linking a project replaces its link.`,
      inputSchema: {
        apiKey: z.string().describe(`Zotero API key from ${KEY_URL}`),
        library: z.string().optional().describe('"user" (default: the key owner\'s library) or "group:<id>" (number from the group URL on zotero.org)'),
        collection: z.string().optional().describe("Collection name or 8-character key. Omit to sync the whole library."),
        projectId: project,
        file: z.string().optional().describe("Target .bib path in the project. Default zotero.bib."),
        format: z.enum(["bibtex", "biblatex"]).optional().describe("Export format. Default bibtex (works with natbib and biblatex)."),
      },
    },
    async ({ apiKey, library, collection, projectId, file, format }) =>
      guard(async () => {
        const r = await svc().link({ apiKey, library, collection, project: projectId, file, format }, ctx);
        return result(
          `Linked.\n${describe(r)}\n\nUse \\bibliography{${r.file.replace(/\.bib$/, "")}} (or \\addbibresource{${r.file}}) in the document. ` +
            `The file follows Zotero changes within seconds while the hosted server runs (poll fallback every ${process.env.ZOTERO_POLL_SECONDS ?? 120}s). Reopen the project if \\cite{ completion does not show the new keys yet.`,
          { link: r },
        );
      }),
  );

  server.registerTool(
    "zotero_unlink",
    {
      title: "Unlink Zotero from a project",
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
      description: "Stop syncing Zotero into a project and forget its stored API key. The .bib file stays in the project; delete it with overleaf_delete if wanted.",
      inputSchema: { projectId: project },
    },
    async ({ projectId }) =>
      guard(async () => {
        const l = await svc().unlink(projectId, ctx);
        return result(`Unlinked ${l.projectName ?? l.projectId}. ${l.file} was left in the project.`, { unlinked: l.projectId, file: l.file });
      }),
  );

  server.registerTool(
    "zotero_status",
    {
      title: "Zotero sync status",
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      description: "List Zotero links: project, target file, library/collection, item count, last sync time and the last error with what to do about it.",
      inputSchema: { projectId: z.string().optional().describe("Only this project (id or name). Default: all links.") },
    },
    async ({ projectId }) =>
      guard(async () => {
        const links = await svc().status(projectId, ctx);
        if (!links.length) return result(`No Zotero links${projectId ? ` for ${projectId}` : ""}. Create one with zotero_link (API key from ${KEY_URL}).`, { links: [] });
        return result(links.map(describe).join("\n\n"), { links });
      }),
  );

  server.registerTool(
    "zotero_sync_now",
    {
      title: "Sync Zotero now",
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
      description: "Pull Zotero changes now instead of waiting for the stream/poll. Cheap when nothing changed (one 304). force rebuilds from scratch and rewrites the file even if unchanged (use if the .bib was deleted or edited by hand).",
      inputSchema: { projectId: z.string().optional().describe("Project id or name. Default: every link."), force: z.boolean().optional() },
    },
    async ({ projectId, force }) =>
      guard(async () => {
        const s = svc();
        const results = projectId ? [await s.syncOne((await s.find(projectId, ctx)).projectId, force ?? false)] : await s.syncAll(force ?? false, ctx);
        if (!results.length) return result(`No Zotero links yet. Create one with zotero_link.`, { results: [] });
        const failed = results.filter((r) => r.mode === "error");
        return {
          ...result(results.map(describe).join("\n\n"), { results }),
          isError: failed.length === results.length ? true : undefined,
        };
      }),
  );

  server.registerTool(
    "zotero_search",
    {
      title: "Search the synced Zotero items",
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
      description:
        "Find items in a linked project's Zotero library by words from the title, author names, year or citation key. Returns citation keys usable in \\cite{} and whether each is already in the project's bib. " +
        "everywhere=true also searches the full Zotero library online (useful when the link covers one collection); cite such an item with zotero_cite.",
      inputSchema: {
        q: z.string().describe("Search words, e.g. 'vaswani attention 2017'"),
        projectId: project,
        limit: z.number().int().min(1).max(100).optional(),
        everywhere: z.boolean().optional(),
      },
    },
    async ({ q, projectId, limit, everywhere }) =>
      guard(async () => {
        const s = svc();
        const link = await s.find(projectId, ctx);
        const results = everywhere ? await s.searchRemote(link.projectId, q, limit ?? 20) : await s.search(link.projectId, q, limit ?? 20);
        if (!results.length) {
          return result(
            `No matches for "${q}" in ${link.file} (${link.itemCount} items).${everywhere || !link.collectionKey ? "" : " Try everywhere: true to search the whole Zotero library."}`,
            { results: [] },
          );
        }
        return result(
          results.map((r) => `${r.key}${r.inBib ? "" : " [not in bib]"}  ${r.authors}${r.year ? ` (${r.year})` : ""}: ${r.title}  {zotero ${r.zoteroKey}}`).join("\n"),
          { results },
        );
      }),
  );

  server.registerTool(
    "zotero_cite",
    {
      title: "Cite a Zotero item",
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
      description:
        "Make sure a Zotero item is in the project's synced bib and return the \\cite{key} to insert. Accepts a citation key or an 8-character Zotero item key (from zotero_search). Items outside a collection-scoped link are added and kept on later syncs. Does not edit the .tex file: insert the returned text with overleaf_edit_file.",
      inputSchema: { key: z.string().describe("Citation key (e.g. vaswani2017attention) or Zotero item key (e.g. ABCD2345)"), projectId: project },
    },
    async ({ key, projectId }) =>
      guard(async () => {
        const s = svc();
        const link = await s.find(projectId, ctx);
        const r = await s.cite(link.projectId, key);
        return result(`\\cite{${r.key}}${r.added ? `  (added to ${link.file})` : `  (already in ${link.file})`}`, { ...r, cite: `\\cite{${r.key}}`, file: link.file });
      }),
  );
};
