// HTTP API for the browser extension, under /mcp/zotero/ (Caddy routes /mcp* here).
// Auth = the user's own Overleaf session cookie, checked against Overleaf itself,
// plus X-Requested-With: overleaf-zotero and a same-origin Origin (CSRF guard).
// No CORS headers are ever sent, so other sites cannot read responses.
import type { IncomingMessage, ServerResponse } from "node:http";
import { createHash } from "node:crypto";
import { BASE_URL } from "../config.js";
import type { ZoteroService } from "./service.js";

const CACHE_MS = 60_000;
const OBJECT_ID = /^[0-9a-f]{24}$/;

function siteOrigins(): Set<string> {
  const out = new Set<string>();
  for (const raw of [process.env.OVERLEAF_SITE_URL, ...(process.env.ZOTERO_ALLOWED_ORIGINS ?? "").split(",")]) {
    const v = raw?.trim();
    if (!v) continue;
    try {
      out.add(new URL(v).origin);
    } catch {}
  }
  return out;
}

type Fetch = (input: string, init?: RequestInit) => Promise<Response>;

export class ZoteroHttpApi {
  private users = new Map<string, { id: string | null; at: number }>();
  private access = new Map<string, { ok: boolean; at: number }>();

  constructor(
    private readonly service: ZoteroService,
    private readonly overleafBase: string = BASE_URL,
    private readonly fetchImpl: Fetch = (u, i) => fetch(u, i),
    private readonly origins: Set<string> = siteOrigins(),
  ) {}

  private send(res: ServerResponse, status: number, body: unknown): void {
    res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store", "x-content-type-options": "nosniff" }).end(JSON.stringify(body));
  }

  private originOk(req: IncomingMessage): boolean {
    const origin = req.headers.origin;
    if (origin && origin !== "null") {
      if (this.origins.has(origin)) return true;
      // Same host as the request (covers installs where OVERLEAF_SITE_URL is unset).
      const host = req.headers["x-forwarded-host"] ?? req.headers.host;
      try {
        return new URL(origin).host === host;
      } catch {
        return false;
      }
    }
    const site = req.headers["sec-fetch-site"];
    return !site || site === "same-origin" || site === "none";
  }

  private overleafHeaders(cookie: string): Record<string, string> {
    return { cookie, accept: "application/json", "x-forwarded-proto": "https" };
  }

  /** The Overleaf user id for this cookie, via GET /user/personal_info (cached ~60s). */
  async userFor(cookie: string): Promise<string | null> {
    if (!cookie) return null;
    const k = createHash("sha256").update(cookie).digest("hex");
    const hit = this.users.get(k);
    if (hit && Date.now() - hit.at < CACHE_MS) return hit.id;
    let id: string | null = null;
    try {
      const res = await this.fetchImpl(`${this.overleafBase}/user/personal_info`, { headers: this.overleafHeaders(cookie), redirect: "manual" });
      if (res.status === 200) id = ((await res.json()) as { id?: string }).id ?? null;
    } catch {
      id = null;
    }
    if (this.users.size > 5000) this.users.clear();
    this.users.set(k, { id, at: Date.now() });
    return id;
  }

  /** Can this user read the project? GET /project/:id/entities answers 200 only for members. */
  async canRead(cookie: string, userId: string, projectId: string): Promise<boolean> {
    const k = `${userId}:${projectId}`;
    const hit = this.access.get(k);
    if (hit && Date.now() - hit.at < CACHE_MS) return hit.ok;
    let ok = false;
    try {
      const res = await this.fetchImpl(`${this.overleafBase}/project/${projectId}/entities`, { headers: this.overleafHeaders(cookie), redirect: "manual" });
      ok = res.status === 200;
    } catch {}
    if (this.access.size > 5000) this.access.clear();
    this.access.set(k, { ok, at: Date.now() });
    return ok;
  }

  private async body(req: IncomingMessage): Promise<Record<string, unknown>> {
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const c of req) {
      size += (c as Buffer).length;
      if (size > 16_384) throw new Error("body too large");
      chunks.push(c as Buffer);
    }
    const raw = Buffer.concat(chunks).toString("utf8");
    const parsed = raw ? JSON.parse(raw) : {};
    return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : {};
  }

  async handle(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
    const route = url.pathname.replace(/^\/mcp\/zotero\/?/, "").replace(/\/$/, "");
    const method = req.method ?? "GET";
    const known = (route === "status" || route === "search") ? method === "GET" : route === "cite" ? method === "POST" : null;
    if (known === null) return this.send(res, 404, { error: "not found" });
    if (!known) return this.send(res, 405, { error: "method not allowed" });
    if (req.headers["x-requested-with"] !== "overleaf-zotero" || !this.originOk(req)) {
      return this.send(res, 403, { error: "forbidden: send X-Requested-With: overleaf-zotero from the Overleaf origin" });
    }
    const cookie = req.headers.cookie ?? "";
    const userId = await this.userFor(cookie);
    if (!userId) return this.send(res, 401, { error: "not signed in" });

    let params: Record<string, unknown>;
    try {
      params = method === "POST" ? await this.body(req) : Object.fromEntries(url.searchParams);
    } catch {
      return this.send(res, 400, { error: "invalid JSON body" });
    }
    const projectId = typeof params.projectId === "string" ? params.projectId : "";
    if (!OBJECT_ID.test(projectId)) return this.send(res, 400, { error: "projectId is required" });
    if (!(await this.canRead(cookie, userId, projectId))) return this.send(res, 404, { error: "project not linked" });

    const link = await this.service.linkFor(projectId);
    if (route === "status") {
      if (!link) return this.send(res, 200, { linked: false });
      return this.send(res, 200, { linked: true, file: link.file, items: link.itemCount, lastSync: link.lastSync });
    }
    if (!link) return this.send(res, 404, { error: "project not linked" });

    if (route === "search") {
      const q = typeof params.q === "string" ? params.q.slice(0, 200) : "";
      const limit = Math.max(1, Math.min(Number(params.limit ?? 20) || 20, 100));
      const results = (await this.service.search(projectId, q, limit)).map(({ key, title, authors, year, type, inBib }) => ({ key, title, authors, year, type, inBib }));
      return this.send(res, 200, { results });
    }

    const key = typeof params.key === "string" ? params.key.trim() : "";
    if (!key || key.length > 200) return this.send(res, 400, { error: "key is required" });
    try {
      return this.send(res, 200, await this.service.cite(projectId, key));
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return this.send(res, /^No Zotero item/.test(msg) ? 404 : 502, { error: msg });
    }
  }
}
