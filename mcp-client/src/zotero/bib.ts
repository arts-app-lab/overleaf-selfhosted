// Pure helpers: citation keys, the rendered .bib file, and local search.
import { createHash } from "node:crypto";
import type { BibFormat, CachedItem, SearchResult, ZoteroApiItem } from "./types.js";

export const BIB_HEADER =
  "% Managed by Zotero sync — edits here are overwritten. Put your own entries in another .bib.";

/** Characters BibTeX/biber accept in a key: no whitespace, braces, comma, quote, hash, percent, tilde, backslash. */
const KEY_CHARS = /^[^\s,{}()"'#%~\\=]+$/;

export function validCitekey(key: string | undefined): key is string {
  return Boolean(key && KEY_CHARS.test(key));
}

/**
 * The citation key Zotero users expect. Better BibTeX pins keys in `extra` as a
 * `Citation Key: xyz` line (older BBT: `bibtex: xyz`); recent Zotero has a native
 * `citationKey` field. Returns undefined when neither is set.
 */
export function pinnedCitekey(data: ZoteroApiItem["data"]): string | undefined {
  const native = data.citationKey?.trim();
  if (validCitekey(native)) return native;
  for (const line of (data.extra ?? "").split(/\r?\n/)) {
    const m = /^\s*(?:citation key|bibtex)\s*:\s*(\S+)\s*$/i.exec(line);
    if (m && validCitekey(m[1])) return m[1];
  }
  return undefined;
}

const ENTRY_HEAD = /^(\s*@[A-Za-z]+\s*\{)\s*([^,\s]*)\s*,/;

/** The key of the first entry in an exported BibTeX/BibLaTeX string. */
export function entryKey(entry: string): string | undefined {
  return ENTRY_HEAD.exec(entry)?.[2] || undefined;
}

export function rewriteKey(entry: string, key: string): string {
  return entry.replace(ENTRY_HEAD, (_all, head: string) => `${head}${key},`);
}

function yearOf(date: string | undefined): string {
  return /\b(\d{4})\b/.exec(date ?? "")?.[1] ?? "";
}

function authorsOf(data: ZoteroApiItem["data"]): string {
  const creators = data.creators ?? [];
  const main = creators.filter((c) => !c.creatorType || c.creatorType === "author");
  const list = (main.length ? main : creators).map((c) => c.lastName || c.name || c.firstName || "").filter(Boolean);
  if (list.length > 3) return `${list.slice(0, 3).join(", ")} et al.`;
  return list.join(", ");
}

/** Convert an API item into the cached form. Returns null for items without an export (notes, attachments). */
export function toCachedItem(item: ZoteroApiItem, format: BibFormat): CachedItem | null {
  const raw = (format === "biblatex" ? item.biblatex : item.bibtex)?.trim();
  if (!raw || !raw.startsWith("@")) return null;
  const citekey = pinnedCitekey(item.data) ?? entryKey(raw) ?? item.key;
  const d = item.data;
  return {
    key: item.key,
    citekey,
    title: d.title || d.caseName || d.nameOfAct || d.subject || d.shortTitle || "",
    authors: authorsOf(d),
    year: yearOf(d.date),
    type: d.itemType ?? "",
    collections: [...(d.collections ?? [])].sort(),
    entry: rewriteKey(raw, citekey),
  };
}

/**
 * Assign final keys: unique, deterministic. Items keep their citekey unless two
 * share one; then, in Zotero-item-key order, the first keeps it and later ones get
 * b, c, ... appended (the same scheme Zotero and BBT use).
 */
export function assignKeys(items: Iterable<CachedItem>): CachedItem[] {
  const byKey = [...items].sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  const taken = new Set<string>();
  const out: CachedItem[] = [];
  for (const item of byKey) {
    let key = item.citekey;
    if (taken.has(key)) {
      for (let i = 1; ; i++) {
        const candidate = `${item.citekey}${suffix(i)}`;
        if (!taken.has(candidate)) {
          key = candidate;
          break;
        }
      }
    }
    taken.add(key);
    out.push(key === item.citekey ? item : { ...item, citekey: key, entry: rewriteKey(item.entry, key) });
  }
  return out.sort((a, b) => (a.citekey < b.citekey ? -1 : a.citekey > b.citekey ? 1 : a.key < b.key ? -1 : 1));
}

function suffix(i: number): string {
  // 1 -> b, 2 -> c, ... 25 -> z, 26 -> ba ...
  let n = i;
  let s = "";
  while (n > 0) {
    s = String.fromCharCode(97 + (n % 26)) + s;
    n = Math.floor(n / 26);
  }
  return s;
}

/** The full .bib file. Same items in => byte-identical output, so unchanged libraries are no-op writes. */
export function renderBib(items: Iterable<CachedItem>): string {
  const sorted = assignKeys(items);
  const body = sorted.map((i) => i.entry.trim().replace(/\r\n/g, "\n")).join("\n\n");
  return `${BIB_HEADER}\n\n${body}${body ? "\n" : ""}`;
}

export function sha256(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function fold(s: string): string {
  return s.normalize("NFKD").replace(/[̀-ͯ]/g, "").toLowerCase();
}

/**
 * Local fuzzy search over synced items: every query token must appear in the key,
 * title, authors or year. Ranked so key-prefix and author/year matches come first.
 */
export function searchItems(items: CachedItem[], query: string, limit = 20, inBib: (i: CachedItem) => boolean = () => true): SearchResult[] {
  const tokens = fold(query).split(/[\s,;:]+/).filter(Boolean);
  const scored: { item: CachedItem; score: number }[] = [];
  for (const item of items) {
    const key = fold(item.citekey);
    const title = fold(item.title);
    const authors = fold(item.authors);
    const year = item.year;
    let score = 0;
    let ok = true;
    for (const t of tokens) {
      let s = 0;
      if (key === t) s = 12;
      else if (key.startsWith(t)) s = 8;
      else if (year === t) s = 6;
      else if (new RegExp(`(^|[^a-z0-9])${escape(t)}`).test(authors)) s = 6;
      else if (new RegExp(`(^|[^a-z0-9])${escape(t)}`).test(title)) s = 4;
      else if (key.includes(t)) s = 3;
      else if (authors.includes(t) || title.includes(t)) s = 2;
      else if (fold(item.key) === t) s = 10;
      if (!s) {
        ok = false;
        break;
      }
      score += s;
    }
    if (ok) scored.push({ item, score });
  }
  scored.sort((a, b) => b.score - a.score || (b.item.year > a.item.year ? 1 : b.item.year < a.item.year ? -1 : 0) || (a.item.citekey < b.item.citekey ? -1 : 1));
  return scored.slice(0, limit).map(({ item }) => ({
    key: item.citekey,
    zoteroKey: item.key,
    title: item.title,
    authors: item.authors,
    year: item.year,
    type: item.type,
    inBib: inBib(item),
  }));
}

function escape(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
