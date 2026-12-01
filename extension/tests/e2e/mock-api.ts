// The /mcp/zotero API contract, mocked. Used in the page (as fetch) and by
// the Bun test server (for the packed-extension test).

export const PROJECT_ID = "0123456789abcdef01234567";

export interface Item {
  key: string;
  title: string;
  authors: string;
  year: number;
  type: string;
  inBib: boolean;
}

export function library(): Item[] {
  return [
    { key: "knuth84", title: "Literate Programming", authors: "Donald E. Knuth", year: 1984, type: "article", inBib: false },
    { key: "lamport94", title: "LaTeX: A Document Preparation System", authors: "Leslie Lamport", year: 1994, type: "book", inBib: true },
    { key: "knuth86", title: "The TeXbook", authors: "Donald E. Knuth", year: 1986, type: "book", inBib: false },
    { key: "vaswani2017", title: "Attention Is All You Need", authors: "Ashish Vaswani; Noam Shazeer", year: 2017, type: "conference", inBib: false },
  ];
}

export interface MockRequest {
  method: string;
  url: URL;
  headers: Record<string, string>;
  body: any;
  /** Whether the request carried the session (cookie / credentials: include). */
  authed: boolean;
}

export function handle(lib: Item[], linked: boolean, r: MockRequest): { status: number; body: unknown } {
  const h = Object.fromEntries(Object.entries(r.headers).map(([k, v]) => [k.toLowerCase(), v]));
  if (h["x-requested-with"] !== "overleaf-zotero" || !r.authed) return { status: 401, body: { error: "not signed in" } };
  const pid = r.url.searchParams.get("projectId") ?? r.body?.projectId;
  const path = r.url.pathname;
  if (path === "/mcp/zotero/status")
    return { status: 200, body: linked ? { linked: true, file: "references.bib", items: lib.length, lastSync: "2026-11-30T00:00:00Z" } : { linked: false } };
  if (!linked || pid !== PROJECT_ID) return { status: 404, body: { error: "project not linked" } };
  if (path === "/mcp/zotero/search" && r.method === "GET") {
    const words = (r.url.searchParams.get("q") ?? "").toLowerCase().split(/\s+/).filter(Boolean);
    const limit = Number(r.url.searchParams.get("limit") ?? 20);
    const results = lib
      .filter((it) => words.every((w) => `${it.key} ${it.title} ${it.authors} ${it.year}`.toLowerCase().includes(w)))
      .slice(0, limit);
    return { status: 200, body: { results } };
  }
  if (path === "/mcp/zotero/cite" && r.method === "POST") {
    const it = lib.find((x) => x.key === r.body?.key);
    if (!it) return { status: 404, body: { error: "unknown key" } };
    const added = !it.inBib;
    it.inBib = true;
    return { status: 200, body: { key: it.key, added } };
  }
  return { status: 404, body: { error: "not found" } };
}
