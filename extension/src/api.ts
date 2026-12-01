// Client for the MCP container's Zotero HTTP API (same origin as Overleaf,
// authenticated by the Overleaf session cookie).

export interface ZoteroItem {
  key: string;
  title: string;
  authors: string;
  year: string | number | null;
  type: string;
  inBib: boolean;
}

export interface ZoteroStatus {
  linked: boolean;
  file?: string;
  items?: number;
  lastSync?: string;
}

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export const LINK_HINT =
  "Link Zotero to this project: ask Claude 'link my Zotero to this project' or run bun run zotero:link";
export const SIGNIN_HINT = "Sign in to Overleaf again, then retry.";

export class ApiError extends Error {
  constructor(
    public status: number,
    message: string,
    public hint: string,
  ) {
    super(message);
  }
}

export function hintFor(status: number, serverError?: string): string {
  if (status === 401) return SIGNIN_HINT;
  if (status === 404) return LINK_HINT;
  if (status === 403)
    return "The Zotero API refused the request (403): it must come from the Overleaf page itself. Reload the project tab; if Overleaf is served under another URL, add it to ZOTERO_ALLOWED_ORIGINS in .env and run bun run up.";
  if (status === 0) return "Can't reach the Zotero API at /mcp/zotero. Is the hosted MCP container running?";
  return serverError ? `Zotero API error: ${serverError}` : `Zotero API error (HTTP ${status}).`;
}

export class ZoteroApi {
  constructor(
    private origin: string,
    private projectId: string,
    private fetchImpl: FetchLike,
  ) {}

  private async call<T>(path: string, init?: RequestInit): Promise<T> {
    let res: Response;
    try {
      res = await this.fetchImpl(this.origin + path, {
        ...init,
        credentials: "include",
        headers: { "X-Requested-With": "overleaf-zotero", ...(init?.body ? { "Content-Type": "application/json" } : {}) },
      });
    } catch (e) {
      throw new ApiError(0, String(e), hintFor(0));
    }
    let body: unknown = null;
    try {
      body = await res.json();
    } catch {
      /* non-JSON */
    }
    if (!res.ok) {
      const err = (body as { error?: string } | null)?.error;
      throw new ApiError(res.status, err ?? `HTTP ${res.status}`, hintFor(res.status, err));
    }
    return body as T;
  }

  status(): Promise<ZoteroStatus> {
    return this.call(`/mcp/zotero/status?projectId=${encodeURIComponent(this.projectId)}`);
  }

  async search(q: string, limit = 20): Promise<ZoteroItem[]> {
    const p = new URLSearchParams({ projectId: this.projectId, q, limit: String(limit) });
    const r = await this.call<{ results?: ZoteroItem[] }>(`/mcp/zotero/search?${p}`);
    return r.results ?? [];
  }

  cite(key: string): Promise<{ key: string; added: boolean }> {
    return this.call(`/mcp/zotero/cite`, {
      method: "POST",
      body: JSON.stringify({ projectId: this.projectId, key }),
    });
  }
}

export function projectIdFromPath(pathname: string): string | null {
  const m = /^\/project\/([0-9a-f]{24})(?:\/|$)/.exec(pathname);
  return m ? m[1]! : null;
}
