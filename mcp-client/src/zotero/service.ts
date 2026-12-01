// Zotero <-> Overleaf sync: links, the background runner (stream + poll), search and cite.
import fs from "node:fs";
import path from "node:path";
import { HOME_DIR } from "../config.js";
import { AppContext } from "../context.js";
import { KEY_URL, ZoteroApi, ZoteroError } from "./api.js";
import { assignKeys, renderBib, searchItems, sha256, toCachedItem, validCitekey } from "./bib.js";
import { ZoteroStore } from "./store.js";
import { ZoteroStream } from "./stream.js";
import { syncItems } from "./sync.js";
import type { BibFormat, CachedItem, LibraryRef, SearchResult, ZoteroLink } from "./types.js";

export const POLL_SECONDS = Number(process.env.ZOTERO_POLL_SECONDS ?? 120);

export interface LinkStatus {
  projectId: string;
  projectName?: string;
  file: string;
  library: string;
  collection?: string;
  format: BibFormat;
  items: number;
  version: number;
  lastSync?: string;
  lastWrite?: string;
  lastError?: string;
}

export interface SyncResult extends LinkStatus {
  mode: "full" | "incremental" | "unchanged" | "error";
  wrote: boolean;
}

export interface LinkRequest {
  apiKey: string;
  /** "user" (the key's own library) or "group:<id>". */
  library?: string;
  collection?: string;
  /** Project id or exact name; defaults to the selected project. */
  project?: string;
  file?: string;
  format?: BibFormat;
}

/**
 * Maps an Overleaf user id to the AppContext that writes as that user. Today the
 * hosted server has one admin context; per-user OAuth can plug a real mapping in.
 */
export type ContextFor = (userId: string) => Promise<AppContext>;

type Fetch = (input: string, init?: RequestInit) => Promise<Response>;

export function libraryLabel(lib: LibraryRef): string {
  return `${lib.type}:${lib.id}`;
}

export function statusOf(l: ZoteroLink): LinkStatus {
  return {
    projectId: l.projectId,
    projectName: l.projectName,
    file: l.file,
    library: libraryLabel(l.library),
    collection: l.collectionKey ? `${l.collectionName ?? ""} (${l.collectionKey})`.trim() : undefined,
    format: l.format,
    items: l.itemCount,
    version: l.version,
    lastSync: l.lastSync,
    lastWrite: l.lastWrite,
    lastError: l.lastError,
  };
}

function cleanFile(file: string | undefined): string {
  const f = (file ?? "zotero.bib").trim().replace(/^\/+/, "");
  if (!f.toLowerCase().endsWith(".bib")) throw new Error(`file must end in .bib (got "${f}"); for example zotero.bib.`);
  if (f.split("/").some((s) => s === ".." || s === "")) throw new Error(`file "${f}" is not a valid project path.`);
  return f;
}

export class ZoteroService {
  readonly store: ZoteroStore;
  private readonly locks = new Map<string, Promise<unknown>>();
  private readonly userIds = new WeakMap<AppContext, string>();
  private stream: ZoteroStream | null = null;
  private poller: ReturnType<typeof setInterval> | null = null;
  private pending = new Map<string, ReturnType<typeof setTimeout>>();

  constructor(
    readonly defaultContext: AppContext,
    opts: { store?: ZoteroStore; fetch?: Fetch; contextFor?: ContextFor; apiBase?: string; homeDir?: string } = {},
  ) {
    const home = opts.homeDir ?? HOME_DIR;
    this.store = opts.store ?? new ZoteroStore(path.join(home, "zotero"));
    this.fetchImpl = opts.fetch;
    this.apiBase = opts.apiBase;
    this.contextFor = opts.contextFor ?? ((userId) => this.userContext(home, userId));
  }

  private readonly userContexts = new Map<string, AppContext>();

  /**
   * Hosted OAuth users keep their own Overleaf session in <home>/users/<overleaf user id>/
   * (see oauth/overleaf.ts); write as them when it exists, otherwise as the admin context.
   */
  private async userContext(home: string, userId: string): Promise<AppContext> {
    if (!/^[0-9a-f]{24}$/.test(userId)) return this.defaultContext;
    const dir = path.join(home, "users", userId);
    if (!fs.existsSync(path.join(dir, "session.json"))) return this.defaultContext;
    let ctx = this.userContexts.get(userId);
    if (!ctx) {
      ctx = new AppContext({ homeDir: dir, userBound: true });
      this.userContexts.set(userId, ctx);
    }
    return ctx;
  }

  /** Links this context may see: the admin context sees all, everyone else their own. */
  async visibleLinks(ctx: AppContext): Promise<ZoteroLink[]> {
    const links = await this.store.links();
    if (ctx === this.defaultContext) return links;
    const me = await this.userIdOf(ctx);
    return links.filter((l) => l.ownerUserId === me);
  }
  private readonly fetchImpl?: Fetch;
  private readonly apiBase?: string;
  readonly contextFor: ContextFor;

  api(apiKey: string): ZoteroApi {
    return new ZoteroApi(apiKey, this.fetchImpl, this.apiBase);
  }

  private apiFor(link: ZoteroLink): ZoteroApi {
    return this.api(this.store.box.open(link.apiKeyEnc));
  }

  /** Serialize work per project so a cite and a sync never interleave writes. */
  private exclusive<T>(projectId: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.locks.get(projectId) ?? Promise.resolve();
    const run = prev.catch(() => undefined).then(fn);
    this.locks.set(projectId, run.catch(() => undefined));
    return run;
  }

  /** The Overleaf user id of a context's session (cached). */
  async userIdOf(ctx: AppContext): Promise<string> {
    const known = this.userIds.get(ctx);
    if (known) return known;
    await ctx.ensureSession();
    const res = await ctx.client.request("/user/personal_info", { headers: { accept: "application/json" } });
    const info = (await res.json().catch(() => ({}))) as { id?: string };
    if (!info.id) throw new Error("Could not read the signed-in Overleaf user (GET /user/personal_info).");
    this.userIds.set(ctx, info.id);
    return info.id;
  }

  private async resolveProject(ctx: AppContext, project?: string): Promise<{ id: string; name?: string }> {
    await ctx.ensureSession();
    const id = project ?? (await ctx.state.resolve().catch(() => undefined));
    if (!id) throw new Error("No project given. Pass projectId (id or exact project name), or select one with overleaf_select_project.");
    const projects = await ctx.client.listProjects();
    const hit =
      projects.find((p) => p.id === id) ??
      (() => {
        const byName = projects.filter((p) => p.name.toLowerCase() === id.toLowerCase());
        if (byName.length > 1) throw new Error(`Several projects are named "${id}": ${byName.map((p) => p.id).join(", ")}. Pass the project id instead.`);
        return byName[0];
      })();
    if (!hit) {
      throw new Error(
        `The signed-in Overleaf account cannot see project "${id}". zotero.bib is written as that account (your own when connected over OAuth, the admin OVERLEAF_EMAIL with the MCP token), ` +
          `so it must own the project or be a collaborator with edit access: in Overleaf open the project, Share, invite that email as "Can edit", accept the invite, then link again. ` +
          `overleaf_list_projects shows what it can see.`,
      );
    }
    if (hit.accessLevel && !["owner", "readAndWrite"].includes(hit.accessLevel)) {
      throw new Error(`The signed-in account only has "${hit.accessLevel}" access to "${hit.name}". Give it "Can edit" in Share, then link again.`);
    }
    return { id: hit.id, name: hit.name };
  }

  private async resolveLibrary(api: ZoteroApi, spec: string | undefined): Promise<LibraryRef> {
    let info;
    try {
      info = await api.keyInfo();
    } catch (err) {
      if (err instanceof ZoteroError && (err.status === 403 || err.status === 404)) {
        throw new Error(`Zotero rejected the API key. Create one at ${KEY_URL} ("Allow library access"; read-only is enough; for group libraries also allow group read access) and pass it as apiKey.`);
      }
      throw err;
    }
    const s = (spec ?? "user").trim();
    if (s === "user") {
      if (info.access?.user && info.access.user.library === false) throw new Error(`This API key has no access to your personal library. Edit it at https://www.zotero.org/settings/keys and tick "Allow library access".`);
      return { type: "user", id: String(info.userID) };
    }
    const m = /^group:(\d+)$/.exec(s);
    if (!m) throw new Error(`library must be "user" or "group:<numeric id>" (got "${s}"). The group id is the number in the group's zotero.org URL.`);
    const groups = info.access?.groups;
    if (groups && !groups.all && !groups[m[1] as string]) {
      throw new Error(`This API key cannot read group ${m[1]}. Edit it at https://www.zotero.org/settings/keys and allow read access to that group (or all groups).`);
    }
    return { type: "group", id: m[1] as string };
  }

  private async resolveCollection(api: ZoteroApi, lib: LibraryRef, spec: string): Promise<{ key: string; name: string }> {
    const all = await api.collections(lib);
    const exact = all.find((c) => c.key === spec);
    if (exact) return { key: exact.key, name: exact.data.name };
    const named = all.filter((c) => c.data.name.toLowerCase() === spec.toLowerCase());
    if (named.length === 1) return { key: named[0]!.key, name: named[0]!.data.name };
    if (named.length > 1) throw new Error(`Several collections are named "${spec}": ${named.map((c) => c.key).join(", ")}. Pass the collection key instead.`);
    const names = all.map((c) => `${c.data.name} (${c.key})`).slice(0, 30).join(", ");
    throw new Error(`No collection "${spec}" in ${libraryLabel(lib)}. Available: ${names || "none"}. Omit collection to sync the whole library.`);
  }

  async link(req: LinkRequest, ctx: AppContext = this.defaultContext): Promise<SyncResult> {
    const apiKey = req.apiKey.trim();
    if (!/^[A-Za-z0-9]{16,64}$/.test(apiKey)) throw new Error(`apiKey does not look like a Zotero API key. Create one at ${KEY_URL} (read-only library access is enough).`);
    const file = cleanFile(req.file);
    const format: BibFormat = req.format ?? "bibtex";
    const api = this.api(apiKey);
    const library = await this.resolveLibrary(api, req.library);
    const collection = req.collection ? await this.resolveCollection(api, library, req.collection.trim()) : undefined;
    const project = await this.resolveProject(ctx, req.project);
    const existing = (await this.store.links()).find((l) => l.projectId === project.id);
    const link: ZoteroLink = {
      projectId: project.id,
      projectName: project.name,
      ownerUserId: await this.userIdOf(ctx),
      library,
      collectionKey: collection?.key,
      collectionName: collection?.name,
      apiKeyEnc: this.store.box.seal(apiKey),
      file,
      format,
      version: 0,
      pinned: [],
      itemCount: 0,
      createdAt: existing?.createdAt ?? new Date().toISOString(),
    };
    await this.store.put(link);
    await this.store.dropItems(project.id);
    const result = await this.syncOne(project.id, true);
    if (result.mode === "error") {
      await this.store.update(project.id, () => null);
      throw new Error(`Linked, but the first sync failed, so the link was removed: ${result.lastError}`);
    }
    this.refreshStream();
    return result;
  }

  async unlink(project: string | undefined, ctx: AppContext = this.defaultContext): Promise<ZoteroLink> {
    const link = await this.find(project, ctx);
    await this.store.update(link.projectId, () => null);
    await this.store.dropItems(link.projectId);
    this.refreshStream();
    return link;
  }

  /** A link by project id, or by project name among links. Throws an actionable error. */
  async find(project: string | undefined, ctx: AppContext = this.defaultContext): Promise<ZoteroLink> {
    const links = await this.visibleLinks(ctx);
    const id = project ?? (await ctx.state.resolve().catch(() => undefined));
    const hit = links.find((l) => l.projectId === id) ?? links.find((l) => id && l.projectName?.toLowerCase() === id.toLowerCase());
    if (!hit) {
      const known = links.map((l) => `${l.projectName ?? "?"} (${l.projectId})`).join(", ");
      throw new Error(
        id
          ? `Project "${id}" is not linked to Zotero. Link it with zotero_link (or bun run zotero:link --project <name> --api-key-stdin). Linked: ${known || "none"}.`
          : `No project given. Pass projectId. Linked projects: ${known || "none"}.`,
      );
    }
    return hit;
  }

  async linkFor(projectId: string): Promise<ZoteroLink | undefined> {
    return (await this.store.links()).find((l) => l.projectId === projectId);
  }

  async status(project?: string, ctx: AppContext = this.defaultContext): Promise<LinkStatus[]> {
    const links = await this.visibleLinks(ctx);
    return (project ? links.filter((l) => l.projectId === project || l.projectName === project) : links).map(statusOf);
  }

  async syncAll(force = false, ctx: AppContext = this.defaultContext): Promise<SyncResult[]> {
    const out: SyncResult[] = [];
    for (const l of await this.visibleLinks(ctx)) out.push(await this.syncOne(l.projectId, force));
    return out;
  }

  /** Sync one link and write the bib if it changed. Never throws; errors land in lastError. */
  syncOne(projectId: string, force = false): Promise<SyncResult> {
    return this.exclusive(projectId, async () => {
      const link = await this.linkFor(projectId);
      if (!link) throw new Error(`Project ${projectId} is not linked.`);
      try {
        const cache = await this.store.items(projectId);
        const outcome = await syncItems(this.apiFor(link), link, cache, force);
        let wrote = false;
        if (outcome.changed || force) {
          await this.store.saveItems(projectId, outcome.items);
          wrote = await this.writeIfChanged(link, outcome.items, force);
        }
        const now = new Date().toISOString();
        const next = await this.store.update(projectId, (l) => ({
          ...l,
          version: outcome.version,
          itemCount: outcome.items.size,
          lastSync: now,
          lastWrite: wrote ? now : l.lastWrite,
          lastHash: wrote ? sha256(renderBib(outcome.items.values())) : l.lastHash,
          lastError: undefined,
        }));
        return { ...statusOf(next ?? link), mode: outcome.mode, wrote };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        const next = await this.store.update(projectId, (l) => ({ ...l, lastError: msg }));
        return { ...statusOf(next ?? link), lastError: msg, mode: "error", wrote: false };
      }
    });
  }

  private async writeIfChanged(link: ZoteroLink, items: Map<string, CachedItem>, force: boolean): Promise<boolean> {
    const content = renderBib(items.values());
    if (!force && sha256(content) === link.lastHash) return false;
    await this.writeBib(link, content);
    return true;
  }

  /** Write the target file as the link owner and tell open editors to re-index citation keys. */
  private async writeBib(link: ZoteroLink, content: string): Promise<void> {
    const ctx = await this.contextFor(link.ownerUserId);
    await ctx.ensureSession();
    try {
      await ctx.workspace.writeText(link.projectId, link.file, content, { force: true });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new Error(`Could not write ${link.file} in project ${link.projectName ?? link.projectId}: ${msg}. The linking account needs edit access to the project (Share -> "Can edit"); if it signed in over OAuth and was signed out, reconnect the MCP connector.`);
    }
    // Overleaf indexes \cite keys in the browser; this broadcast makes open editors re-read the .bib files.
    try {
      const token = await ctx.client.csrfToken();
      await ctx.client.request(`/project/${link.projectId}/references/indexAll`, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json", "x-csrf-token": token },
        body: JSON.stringify({ shouldBroadcast: true, clientId: "zotero-sync" }),
      });
    } catch {
      // Best effort: editors also re-index when the project is (re)opened.
    }
  }

  /** Items in the bib with their final (deduplicated) keys. */
  async bibItems(projectId: string): Promise<CachedItem[]> {
    return assignKeys((await this.store.items(projectId)).values());
  }

  async search(projectId: string, q: string, limit = 20): Promise<SearchResult[]> {
    const items = await this.bibItems(projectId);
    return searchItems(items, q, Math.max(1, Math.min(limit, 100)));
  }

  /** Search the whole Zotero library on zotero.org (for items outside a collection-scoped link). */
  async searchRemote(projectId: string, q: string, limit = 20): Promise<SearchResult[]> {
    const link = await this.find(projectId);
    const raw = await this.apiFor(link).searchRemote(link.library, link.format, q, limit);
    const inBib = new Set((await this.bibItems(projectId)).map((i) => i.key));
    const items = raw.map((r) => toCachedItem(r, link.format)).filter((c): c is CachedItem => c !== null);
    return searchItems(items, "", limit, (i) => inBib.has(i.key));
  }

  /**
   * Make sure an item (Zotero item key or citation key) is in the target bib. For
   * whole-library links it already is once synced; for collection links it is fetched
   * from the full library and pinned so later syncs keep it.
   */
  cite(projectId: string, key: string): Promise<{ key: string; added: boolean }> {
    return this.exclusive(projectId, async () => {
      const link = await this.linkFor(projectId);
      if (!link) throw new Error(`Project ${projectId} is not linked to Zotero.`);
      const k = key.trim();
      const present = (await this.bibItems(projectId)).find((i) => i.citekey === k || i.key === k);
      if (present) return { key: present.citekey, added: false };

      const api = this.apiFor(link);
      let raw = /^[A-Z0-9]{8}$/.test(k) ? (await api.itemsByKey(link.library, link.format, [k]))[0] : undefined;
      if (!raw && validCitekey(k)) {
        const found = await api.searchRemote(link.library, link.format, k, 25);
        raw = found.find((r) => toCachedItem(r, link.format)?.citekey === k);
      }
      const item = raw && !raw.data.deleted ? toCachedItem(raw, link.format) : null;
      if (!item) throw new Error(`No Zotero item "${k}" in ${libraryLabel(link.library)}. Use zotero_search to find the key.`);

      const items = await this.store.items(projectId);
      items.set(item.key, item);
      await this.store.saveItems(projectId, items);
      const pinned = link.collectionKey && !item.collections.includes(link.collectionKey) ? [...new Set([...link.pinned, item.key])].sort() : link.pinned;
      const content = renderBib(items.values());
      await this.writeBib(link, content);
      await this.store.update(projectId, (l) => ({ ...l, pinned, itemCount: items.size, lastHash: sha256(content), lastWrite: new Date().toISOString() }));
      const final = assignKeys(items.values()).find((i) => i.key === item.key);
      return { key: final?.citekey ?? item.citekey, added: true };
    });
  }

  // ---------- background runner ----------

  /** Start polling (every ZOTERO_POLL_SECONDS) and the streaming connection. */
  start(): void {
    if (this.poller) return;
    const log = (m: string) => process.stderr.write(`[zotero] ${m}\n`);
    this.stream = new ZoteroStream((topic) => void this.onTopic(topic));
    const tick = async () => {
      for (const r of await this.syncAll().catch(() => [])) {
        if (r.mode === "error") log(`${r.projectId}: ${r.lastError}`);
        else if (r.wrote) log(`${r.projectId}: wrote ${r.file} (${r.items} items, ${r.mode})`);
      }
      this.refreshStream();
    };
    this.poller = setInterval(() => void tick(), Math.max(15, POLL_SECONDS) * 1000);
    this.poller.unref?.();
    void tick();
    log(`sync runner started (poll ${POLL_SECONDS}s, stream ${this.stream.enabled ? "on" : "off"})`);
  }

  stop(): void {
    if (this.poller) clearInterval(this.poller);
    this.poller = null;
    this.stream?.stop();
  }

  private refreshStream(): void {
    if (!this.stream) return;
    void this.store.links().then((links) => {
      const byKey = new Map<string, Set<string>>();
      for (const l of links) {
        let key: string;
        try {
          key = this.store.box.open(l.apiKeyEnc);
        } catch {
          continue;
        }
        const set = byKey.get(key) ?? new Set();
        set.add(ZoteroApi.prefix(l.library));
        byKey.set(key, set);
      }
      this.stream?.setSubscriptions([...byKey].map(([apiKey, topics]) => ({ apiKey, topics: [...topics] })));
    });
  }

  private async onTopic(topic: string): Promise<void> {
    for (const l of await this.store.links()) {
      if (ZoteroApi.prefix(l.library) !== topic) continue;
      // Debounce bursts of updates (a Zotero client sync can bump the version several times).
      const t = this.pending.get(l.projectId);
      if (t) clearTimeout(t);
      this.pending.set(
        l.projectId,
        setTimeout(() => {
          this.pending.delete(l.projectId);
          void this.syncOne(l.projectId);
        }, 2000),
      );
    }
  }
}

let shared: ZoteroService | null = null;

/** One service per process, created with the first context that asks for it. */
export function zoteroService(ctx: AppContext, homeDir?: string): ZoteroService {
  shared ??= new ZoteroService(ctx, { homeDir });
  return shared;
}
