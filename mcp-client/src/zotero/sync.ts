// Version-based incremental sync of one link's item cache (no Overleaf I/O here).
import { ZoteroApi } from "./api.js";
import { toCachedItem } from "./bib.js";
import type { CachedItem, ZoteroApiItem, ZoteroLink } from "./types.js";

export interface SyncOutcome {
  items: Map<string, CachedItem>;
  version: number;
  /** false when Zotero answered 304 Not Modified (nothing to do). */
  changed: boolean;
  mode: "full" | "incremental" | "unchanged";
}

function belongs(link: ZoteroLink, item: ZoteroApiItem): boolean {
  if (item.data.deleted) return false;
  if (!link.collectionKey) return true;
  return (item.data.collections ?? []).includes(link.collectionKey) || link.pinned.includes(item.key);
}

/**
 * Full pull when the link has never synced (version 0) or `full` is set; otherwise
 * ask only for top-level items changed since `link.version` with
 * If-Modified-Since-Version, so an unchanged library costs one 304.
 */
export async function syncItems(
  api: ZoteroApi,
  link: ZoteroLink,
  cache: Map<string, CachedItem>,
  full = false,
): Promise<SyncOutcome> {
  if (full || link.version === 0) {
    const pulled = await api.items(link.library, link.format, { collection: link.collectionKey });
    const items = new Map<string, CachedItem>();
    for (const raw of pulled?.items ?? []) {
      if (raw.data.deleted) continue;
      const c = toCachedItem(raw, link.format);
      if (c) items.set(c.key, c);
    }
    const missingPins = link.collectionKey ? link.pinned.filter((k) => !items.has(k)) : [];
    for (const raw of missingPins.length ? await api.itemsByKey(link.library, link.format, missingPins) : []) {
      if (raw.data.deleted) continue;
      const c = toCachedItem(raw, link.format);
      if (c) items.set(c.key, c);
    }
    return { items, version: pulled?.version ?? link.version, changed: true, mode: "full" };
  }

  const changed = await api.items(link.library, link.format, { since: link.version });
  if (changed === null) return { items: cache, version: link.version, changed: false, mode: "unchanged" };
  const items = new Map(cache);
  for (const raw of changed.items) {
    const c = belongs(link, raw) ? toCachedItem(raw, link.format) : null;
    if (c) items.set(c.key, c);
    else items.delete(raw.key);
  }
  for (const key of await api.deleted(link.library, link.version)) items.delete(key);
  return { items, version: Math.max(changed.version, link.version), changed: true, mode: "incremental" };
}
