// Minimal Zotero Web API v3 client: https://www.zotero.org/support/dev/web_api/v3/basics
import type { BibFormat, LibraryRef, ZoteroApiItem } from "./types.js";

export const ZOTERO_API_BASE = (process.env.ZOTERO_API_BASE || "https://api.zotero.org").replace(/\/+$/, "");
export const KEY_URL = "https://www.zotero.org/settings/keys/new";

export class ZoteroError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
    this.name = "ZoteroError";
  }
}

export interface KeyInfo {
  userID: number;
  username?: string;
  access?: {
    user?: { library?: boolean };
    groups?: Record<string, { library?: boolean; write?: boolean }>;
  };
}

export interface Page<T> {
  /** null when the server answered 304 Not Modified. */
  body: T | null;
  version: number;
  total: number;
}

type Fetch = (input: string, init?: RequestInit) => Promise<Response>;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Shared across clients: Zotero's Backoff applies to the whole API, not one key. */
let notBefore = 0;

export class ZoteroApi {
  constructor(
    private readonly apiKey: string,
    private readonly fetchImpl: Fetch = (u, i) => fetch(u, i),
    private readonly base: string = ZOTERO_API_BASE,
    private readonly maxRetries = 3,
  ) {}

  static prefix(lib: LibraryRef): string {
    return lib.type === "user" ? `/users/${lib.id}` : `/groups/${lib.id}`;
  }

  async request(path: string, params: Record<string, string | number | undefined> = {}, sinceVersion?: number): Promise<Response> {
    const url = new URL(this.base + path);
    for (const [k, v] of Object.entries(params)) if (v !== undefined) url.searchParams.set(k, String(v));
    for (let attempt = 0; ; attempt++) {
      const wait = notBefore - Date.now();
      if (wait > 0) await sleep(Math.min(wait, 120_000));
      const headers: Record<string, string> = { "Zotero-API-Version": "3", "Zotero-API-Key": this.apiKey };
      if (sinceVersion !== undefined) headers["If-Modified-Since-Version"] = String(sinceVersion);
      let res: Response;
      try {
        res = await this.fetchImpl(url.toString(), { headers });
      } catch (err) {
        throw new ZoteroError(`Could not reach the Zotero API at ${this.base} (${err instanceof Error ? err.message : String(err)}). Check the server's internet access (or ZOTERO_API_BASE), then retry with zotero_sync_now.`, 0);
      }
      const backoff = Number(res.headers.get("Backoff") ?? 0);
      if (backoff > 0) notBefore = Math.max(notBefore, Date.now() + backoff * 1000);
      if ((res.status === 429 || res.status === 503) && attempt < this.maxRetries) {
        const retry = Number(res.headers.get("Retry-After") ?? 0) || 2 ** attempt * 5;
        notBefore = Math.max(notBefore, Date.now() + retry * 1000);
        continue;
      }
      if (res.status === 304 || res.ok) return res;
      const body = (await res.text().catch(() => "")).slice(0, 300);
      throw new ZoteroError(describe(res.status, path, body), res.status);
    }
  }

  async json<T>(path: string, params: Record<string, string | number | undefined> = {}, sinceVersion?: number): Promise<Page<T>> {
    const res = await this.request(path, params, sinceVersion);
    const version = Number(res.headers.get("Last-Modified-Version") ?? sinceVersion ?? 0);
    const total = Number(res.headers.get("Total-Results") ?? 0);
    if (res.status === 304) return { body: null, version, total };
    return { body: (await res.json()) as T, version, total };
  }

  async keyInfo(): Promise<KeyInfo> {
    return (await this.json<KeyInfo>("/keys/current")).body as KeyInfo;
  }

  /** Every page of a list endpoint (limit=100, start=...). Returns null on 304. */
  async all<T>(path: string, params: Record<string, string | number | undefined>, sinceVersion?: number): Promise<{ items: T[]; version: number } | null> {
    const items: T[] = [];
    let version = 0;
    for (let start = 0; ; start += 100) {
      const page = await this.json<T[]>(path, { ...params, limit: 100, start }, start === 0 ? sinceVersion : undefined);
      if (page.body === null) return null;
      if (start === 0) version = page.version;
      items.push(...page.body);
      if (page.body.length < 100 || items.length >= page.total) break;
    }
    return { items, version };
  }

  async collections(lib: LibraryRef): Promise<{ key: string; data: { name: string; parentCollection?: string | false } }[]> {
    return (await this.all<{ key: string; data: { name: string } }>(`${ZoteroApi.prefix(lib)}/collections`, {}))?.items ?? [];
  }

  /** Top-level items with their export. `since` = incremental (changed since that version, trashed included). */
  async items(lib: LibraryRef, format: BibFormat, opts: { collection?: string; since?: number } = {}): Promise<{ items: ZoteroApiItem[]; version: number } | null> {
    const scope = opts.collection && opts.since === undefined ? `/collections/${opts.collection}` : "";
    return await this.all<ZoteroApiItem>(
      `${ZoteroApi.prefix(lib)}${scope}/items/top`,
      { format: "json", include: `data,${format}`, since: opts.since, includeTrashed: opts.since === undefined ? undefined : 1 },
      opts.since,
    );
  }

  async itemsByKey(lib: LibraryRef, format: BibFormat, keys: string[]): Promise<ZoteroApiItem[]> {
    const out: ZoteroApiItem[] = [];
    for (let i = 0; i < keys.length; i += 50) {
      const page = await this.json<ZoteroApiItem[]>(`${ZoteroApi.prefix(lib)}/items`, {
        format: "json",
        include: `data,${format}`,
        itemKey: keys.slice(i, i + 50).join(","),
      });
      out.push(...(page.body ?? []));
    }
    return out;
  }

  async searchRemote(lib: LibraryRef, format: BibFormat, q: string, limit = 25): Promise<ZoteroApiItem[]> {
    const page = await this.json<ZoteroApiItem[]>(`${ZoteroApi.prefix(lib)}/items/top`, {
      format: "json",
      include: `data,${format}`,
      q,
      qmode: "everything",
      limit,
    });
    return page.body ?? [];
  }

  async deleted(lib: LibraryRef, since: number): Promise<string[]> {
    const page = await this.json<{ items?: string[] }>(`${ZoteroApi.prefix(lib)}/deleted`, { since });
    return page.body?.items ?? [];
  }
}

function describe(status: number, path: string, body: string): string {
  if (status === 403)
    return `Zotero refused the API key (403 on ${path}). The key may be revoked or lack read access to this library. Create a key at ${KEY_URL} with "Allow library access" (read-only is enough; tick group access for group libraries), then link again.`;
  if (status === 404) return `Zotero has no such library or collection (404 on ${path}). Check the group id / collection, then link again.`;
  return `Zotero API error ${status} on ${path}: ${body}`;
}

/** Test hook. */
export function resetBackoff(): void {
  notBefore = 0;
}
