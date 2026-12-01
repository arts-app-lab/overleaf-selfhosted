// A tiny stand-in for api.zotero.org, for tests and CI only (never call the real API there).
// Implements just what api.ts uses: /keys/current, collections, items/top (+since,
// If-Modified-Since-Version, paging), items?itemKey=, q=, deleted?since=.
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import type { ZoteroApiItem } from "./types.js";

export interface MockItem {
  key: string;
  title: string;
  creators?: { lastName: string; firstName?: string }[];
  date?: string;
  extra?: string;
  itemType?: string;
  collections?: string[];
  deleted?: boolean;
  /** Key Zotero itself would generate in the export. */
  zoteroCitekey?: string;
}

export class MockZotero {
  readonly userID = 4242;
  version = 1;
  private items = new Map<string, { item: MockItem; version: number }>();
  private deletedKeys = new Map<string, number>();
  collections: { key: string; name: string }[] = [{ key: "COLL0001", name: "Thesis" }];
  requests: { path: string; status: number }[] = [];
  private server: Server | null = null;

  constructor(readonly apiKey = "MockZoteroKey000000000000") {}

  /** Add or change items; bumps the library version once. */
  upsert(...items: MockItem[]): void {
    this.version++;
    for (const item of items) {
      this.items.set(item.key, { item, version: this.version });
      this.deletedKeys.delete(item.key);
    }
  }

  remove(...keys: string[]): void {
    this.version++;
    for (const k of keys) if (this.items.delete(k)) this.deletedKeys.set(k, this.version);
  }

  private toApi(m: MockItem, version: number): ZoteroApiItem {
    const first = m.creators?.[0]?.lastName?.toLowerCase().replace(/[^a-z]/g, "") ?? "anon";
    const year = /\d{4}/.exec(m.date ?? "")?.[0] ?? "";
    const word = m.title.toLowerCase().split(/\s+/).find((w) => w.length > 3)?.replace(/[^a-z]/g, "") ?? "";
    const key = m.zoteroCitekey ?? `${first}_${word}_${year}`;
    const authors = (m.creators ?? []).map((c) => `${c.lastName}, ${c.firstName ?? ""}`.trim()).join(" and ");
    const entry = `\n@${m.itemType === "book" ? "book" : "article"}{${key},\n\ttitle = {${m.title}},\n\tauthor = {${authors}},\n\tyear = {${year}},\n}\n`;
    return {
      key: m.key,
      version,
      data: {
        key: m.key,
        itemType: m.itemType ?? "journalArticle",
        title: m.title,
        date: m.date,
        extra: m.extra,
        creators: (m.creators ?? []).map((c) => ({ creatorType: "author", ...c })),
        collections: m.collections ?? [],
        deleted: m.deleted ? 1 : undefined,
      },
      bibtex: entry,
      biblatex: entry.replace("@article", "@article"),
    };
  }

  handle(method: string, rawUrl: string, headers: Record<string, string | undefined>): { status: number; headers: Record<string, string>; body?: unknown } {
    const url = new URL(rawUrl, "http://mock");
    const p = url.pathname;
    const h: Record<string, string> = { "Last-Modified-Version": String(this.version) };
    if (method !== "GET") return { status: 405, headers: h };
    if (headers["zotero-api-key"] !== this.apiKey) return { status: 403, headers: h, body: "Forbidden" };
    if (p === "/keys/current") {
      return { status: 200, headers: h, body: { key: this.apiKey, userID: this.userID, username: "mock", access: { user: { library: true }, groups: { all: { library: true } } } } };
    }
    const lib = new RegExp(`^/(users/${this.userID}|groups/\\d+)(/.*)$`).exec(p);
    if (!lib) return { status: 404, headers: h, body: "Not found" };
    const rest = lib[2] as string;
    const since = Number(url.searchParams.get("since") ?? 0);
    const ims = headers["if-modified-since-version"];
    if (rest === "/collections") {
      return { status: 200, headers: { ...h, "Total-Results": String(this.collections.length) }, body: this.collections.map((c) => ({ key: c.key, data: { name: c.name } })) };
    }
    if (rest === "/deleted") {
      return { status: 200, headers: h, body: { items: [...this.deletedKeys].filter(([, v]) => v > since).map(([k]) => k), collections: [], searches: [], tags: [], settings: [] } };
    }
    const m = /^(?:\/collections\/([A-Z0-9]{8}))?\/items(\/top)?$/.exec(rest);
    if (!m) return { status: 404, headers: h, body: "Not found" };
    if (ims !== undefined && Number(ims) >= this.version) return { status: 304, headers: h };
    const coll = m[1];
    const keys = url.searchParams.get("itemKey")?.split(",");
    const q = url.searchParams.get("q")?.toLowerCase();
    const trashed = url.searchParams.get("includeTrashed") === "1";
    let list = [...this.items.values()]
      .filter(({ item, version }) => (!coll || (item.collections ?? []).includes(coll)) && version > since && (trashed || !item.deleted))
      .filter(({ item }) => !keys || keys.includes(item.key))
      .map(({ item, version }) => this.toApi(item, version))
      .filter((i) => !q || JSON.stringify(i).toLowerCase().includes(q))
      .sort((a, b) => (a.key < b.key ? -1 : 1));
    const total = list.length;
    const start = Number(url.searchParams.get("start") ?? 0);
    const limit = Math.min(Number(url.searchParams.get("limit") ?? 25), 100);
    list = list.slice(start, start + limit);
    return { status: 200, headers: { ...h, "Total-Results": String(total) }, body: list };
  }

  /** In-process fetch, for unit tests. */
  fetch = async (input: string, init?: RequestInit): Promise<Response> => {
    const hdrs: Record<string, string> = {};
    new Headers(init?.headers).forEach((v, k) => (hdrs[k] = v));
    const r = this.handle(init?.method ?? "GET", input, hdrs);
    this.requests.push({ path: new URL(input).pathname + new URL(input).search, status: r.status });
    const body = r.status === 304 || r.body === undefined ? null : typeof r.body === "string" ? r.body : JSON.stringify(r.body);
    return new Response(body, { status: r.status, headers: r.headers });
  };

  async listen(port = 0, host = "127.0.0.1"): Promise<string> {
    this.server = createServer((req, res) => {
      const hdrs: Record<string, string | undefined> = {};
      for (const [k, v] of Object.entries(req.headers)) hdrs[k] = Array.isArray(v) ? v[0] : v;
      const r = this.handle(req.method ?? "GET", req.url ?? "/", hdrs);
      this.requests.push({ path: req.url ?? "/", status: r.status });
      res.writeHead(r.status, { "content-type": "application/json", ...r.headers });
      res.end(r.status === 304 || r.body === undefined ? undefined : typeof r.body === "string" ? r.body : JSON.stringify(r.body));
    });
    await new Promise<void>((resolve) => this.server!.listen(port, host, resolve));
    return `http://${host}:${(this.server.address() as AddressInfo).port}`;
  }

  close(): void {
    this.server?.close();
  }
}
