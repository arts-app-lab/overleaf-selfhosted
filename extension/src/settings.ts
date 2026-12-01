import { DEFAULT_ALT_HOTKEY, DEFAULT_HOTKEY, parseHotkey } from "./hotkey";

export interface Settings {
  /** Overleaf origins, e.g. ["https://overleaf.example.com"]. */
  origins: string[];
  /** Primary hotkey (fixed Ctrl+Space) plus a configurable alternative. */
  altHotkey: string;
}

export const DEFAULTS: Settings = { origins: [], altHotkey: DEFAULT_ALT_HOTKEY };

/** "overleaf.example.com/project/x" -> "https://overleaf.example.com". Throws on junk. */
export function normalizeOrigin(input: string): string {
  let s = input.trim();
  if (!s) throw new Error("Enter your Overleaf URL, e.g. https://overleaf.example.com");
  if (!/^[a-z]+:\/\//i.test(s)) s = (/^(localhost|127\.0\.0\.1)(:|\/|$)/.test(s) ? "http://" : "https://") + s;
  let u: URL;
  try {
    u = new URL(s);
  } catch {
    throw new Error(`Not a URL: ${input}`);
  }
  if (u.protocol !== "https:" && u.protocol !== "http:") throw new Error(`Use an http(s) URL: ${input}`);
  return u.origin;
}

/** Match pattern for permissions.request / content script registration. */
export function originPattern(origin: string): string {
  const u = new URL(origin);
  // Match patterns don't take ports for permissions in all browsers; host + scheme is enough.
  return `${u.protocol}//${u.hostname}/*`;
}

export function projectPattern(origin: string): string {
  const u = new URL(origin);
  return `${u.protocol}//${u.hostname}/project/*`;
}

export function hotkeysFor(s: Settings): string[] {
  const list = [DEFAULT_HOTKEY];
  if (s.altHotkey && parseHotkey(s.altHotkey)) list.push(s.altHotkey);
  return list;
}

/** Read settings from chrome.storage.sync (extension pages / content script only). */
export async function loadSettings(): Promise<Settings> {
  const raw = (await chrome.storage.sync.get({ ...DEFAULTS } as Record<string, unknown>)) as unknown as Partial<Settings>;
  return {
    origins: Array.isArray(raw.origins) ? raw.origins.filter((o): o is string => typeof o === "string") : [],
    altHotkey: typeof raw.altHotkey === "string" ? raw.altHotkey : DEFAULTS.altHotkey,
  };
}
