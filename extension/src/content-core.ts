// Content-script logic: handshake with the page script, the search popup,
// and calls to the Zotero API. Browser-API free so tests can run it in a
// plain page with a mocked fetch; src/content.ts wires in chrome.* storage.

import { ApiError, ZoteroApi, projectIdFromPath, type FetchLike, type ZoteroItem } from "./api";
import { CONTENT_SRC, isPageMessage, type ContentToPage, type Coords } from "./protocol";

export interface ContentDeps {
  fetch: FetchLike;
  hotkeys: string[];
  /** Defaults to window.location. */
  location?: { origin: string; pathname: string };
  debounceMs?: number;
}

export const DEBOUNCE_MS = 150;

const CSS = `
:host { all: initial; }
.box { position: fixed; z-index: 2147483000; width: 440px; max-width: calc(100vw - 16px);
  font: 13px/1.35 system-ui, -apple-system, "Segoe UI", sans-serif;
  background: var(--bg); color: var(--fg); border: 1px solid var(--border); border-radius: 6px;
  box-shadow: 0 6px 24px rgba(0,0,0,.18); overflow: hidden; }
.box.light { --bg:#fff; --fg:#1b222c; --muted:#5f6b7a; --border:#d0d5dd; --sel:#e6f2ec; --accent:#138a36; --input:#f7f8fa; }
.box.dark { --bg:#1e2530; --fg:#e8ecf2; --muted:#9aa5b4; --border:#3a4554; --sel:#24402f; --accent:#4cc27a; --input:#161c25; }
input { all: unset; box-sizing: border-box; display: block; width: 100%; padding: 8px 10px;
  background: var(--input); border-bottom: 1px solid var(--border); color: var(--fg); }
ul { list-style: none; margin: 0; padding: 0; max-height: 300px; overflow-y: auto; }
li { padding: 6px 10px; cursor: pointer; border-left: 3px solid transparent; }
li[aria-selected="true"] { background: var(--sel); border-left-color: var(--accent); }
.t { font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.m { color: var(--muted); font-size: 12px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.k { font-family: ui-monospace, Menlo, Consolas, monospace; }
.badge { font-size: 11px; padding: 0 5px; margin-left: 6px; border-radius: 3px; border: 1px solid var(--border); color: var(--muted); }
.status { padding: 6px 10px; color: var(--muted); font-size: 12px; }
.status.err { color: #c0392b; }
.dark .status.err { color: #ff8a80; }
.foot { padding: 4px 10px; color: var(--muted); font-size: 11px; border-top: 1px solid var(--border); }
`;

export function startContent(deps: ContentDeps): { destroy(): void } {
  const loc = deps.location ?? window.location;
  const projectId = projectIdFromPath(loc.pathname);
  const nonce = Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, "0")).join("");
  const debounceMs = deps.debounceMs ?? DEBOUNCE_MS;
  const api = projectId ? new ZoteroApi(loc.origin, projectId, deps.fetch) : null;
  let insertSeq = 0;

  const send = (m: ContentToPage) => window.postMessage(m, loc.origin);
  const init = () => send({ src: CONTENT_SRC, type: "init", nonce, hotkeys: deps.hotkeys });

  let popup: Popup | null = null;

  const onMessage = (e: MessageEvent) => {
    if (e.source !== window || !isPageMessage(e.data)) return;
    const m = e.data;
    if (m.type === "ready") return init();
    if (m.nonce !== nonce) return;
    if (m.type === "open") {
      popup?.close(false);
      popup = new Popup({
        api,
        coords: m.coords,
        dark: m.dark,
        partial: m.partial,
        otherKeys: m.otherKeys,
        inCite: m.inCite,
        debounceMs,
        onChoose: (item) => {
          popup = null;
          const id = ++insertSeq;
          send({ src: CONTENT_SRC, type: "insert", nonce, key: item.key, id });
          if (api && !item.inBib) {
            api.cite(item.key).catch((err) => toast(err instanceof ApiError ? err.hint : String(err), m.dark));
          } else if (api) {
            // Still tell the server: it is idempotent and keeps the bib in sync.
            api.cite(item.key).catch(() => {});
          }
        },
        onClose: () => {
          popup = null;
          send({ src: CONTENT_SRC, type: "close", nonce });
        },
      });
    }
  };
  window.addEventListener("message", onMessage);
  init();

  return {
    destroy() {
      window.removeEventListener("message", onMessage);
      popup?.close(false);
    },
  };
}

interface PopupOpts {
  api: ZoteroApi | null;
  coords: Coords;
  dark: boolean;
  partial: string;
  otherKeys: string[];
  inCite: boolean;
  debounceMs: number;
  onChoose(item: ZoteroItem): void;
  onClose(): void;
}

class Popup {
  private host: HTMLElement;
  private box: HTMLDivElement;
  private input: HTMLInputElement;
  private list: HTMLUListElement;
  private statusEl: HTMLDivElement;
  private items: ZoteroItem[] = [];
  private sel = 0;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private seq = 0;
  private closed = false;
  /** The editor's contenteditable; refocused synchronously on close so no keystroke is lost. */
  private prevFocus = document.activeElement as HTMLElement | null;

  constructor(private o: PopupOpts) {
    this.host = document.createElement("overleaf-zotero-popup");
    this.host.setAttribute("data-overleaf-zotero", "");
    const root = this.host.attachShadow({ mode: "open" });
    const style = document.createElement("style");
    style.textContent = CSS;
    root.append(style);
    this.box = document.createElement("div");
    this.box.className = `box ${o.dark ? "dark" : "light"}`;
    this.box.setAttribute("role", "dialog");
    this.box.setAttribute("aria-label", "Search Zotero");
    this.input = document.createElement("input");
    this.input.type = "text";
    this.input.placeholder = "Search Zotero by title, author, year or key";
    this.input.setAttribute("aria-label", "Search Zotero");
    this.input.spellcheck = false;
    this.input.value = o.partial;
    this.list = document.createElement("ul");
    this.list.setAttribute("role", "listbox");
    this.statusEl = document.createElement("div");
    this.statusEl.className = "status";
    const foot = document.createElement("div");
    foot.className = "foot";
    foot.textContent = "↑↓ choose · Enter insert · Esc close";
    this.box.append(this.input, this.statusEl, this.list, foot);
    root.append(this.box);
    document.documentElement.append(this.host);
    this.position();

    this.input.addEventListener("input", () => this.schedule());
    this.input.addEventListener("keydown", (e) => this.onKey(e));
    this.list.addEventListener("mousedown", (e) => e.preventDefault()); // keep focus in input
    this.list.addEventListener("click", (e) => {
      const li = (e.target as Element).closest("li");
      if (li) this.choose(Number(li.dataset.i));
    });
    document.addEventListener("mousedown", this.outside, true);
    this.input.focus();

    if (!o.api) {
      this.setStatus("Open a project to search Zotero.", true);
    } else if (o.partial) {
      this.search(o.partial);
    } else {
      this.loadStatus();
    }
  }

  private outside = (e: MouseEvent) => {
    if (!e.composedPath().includes(this.host)) this.close(true);
  };

  private position() {
    const { left, top, bottom } = this.o.coords;
    const w = Math.min(440, window.innerWidth - 16);
    const x = Math.max(8, Math.min(left, window.innerWidth - w - 8));
    this.box.style.left = `${x}px`;
    const spaceBelow = window.innerHeight - bottom;
    if (spaceBelow < 260 && top > spaceBelow) {
      this.box.style.bottom = `${window.innerHeight - top + 4}px`;
    } else {
      this.box.style.top = `${bottom + 4}px`;
    }
  }

  private setStatus(text: string, err = false) {
    this.statusEl.textContent = text;
    this.statusEl.className = err ? "status err" : "status";
    this.statusEl.hidden = !text;
  }

  private async loadStatus() {
    const seq = ++this.seq;
    try {
      const s = await this.o.api!.status();
      if (seq !== this.seq || this.closed) return;
      if (!s.linked) {
        this.setStatus(
          "Link Zotero to this project: ask Claude 'link my Zotero to this project' or run bun run zotero:link",
          true,
        );
      } else {
        this.setStatus(`Type to search ${s.items ?? ""} Zotero items`.replace("  ", " "));
      }
    } catch (e) {
      if (seq === this.seq && !this.closed) this.setStatus(e instanceof ApiError ? e.hint : String(e), true);
    }
  }

  private schedule() {
    if (this.timer) clearTimeout(this.timer);
    const q = this.input.value.trim();
    this.timer = setTimeout(() => {
      this.timer = null;
      if (q) this.search(q);
      else {
        this.render([]);
        this.loadStatus();
      }
    }, this.o.debounceMs);
  }

  private async search(q: string) {
    const seq = ++this.seq;
    this.setStatus("Searching…");
    try {
      const results = await this.o.api!.search(q, 20);
      if (seq !== this.seq || this.closed) return;
      this.render(results);
      this.setStatus(results.length ? "" : `No Zotero items match “${q}”.`);
    } catch (e) {
      if (seq !== this.seq || this.closed) return;
      this.render([]);
      this.setStatus(e instanceof ApiError ? e.hint : String(e), true);
    }
  }

  private render(items: ZoteroItem[]) {
    this.items = items;
    this.sel = 0;
    this.list.replaceChildren(
      ...items.map((it, i) => {
        const li = document.createElement("li");
        li.setAttribute("role", "option");
        li.dataset.i = String(i);
        li.dataset.key = it.key;
        const t = document.createElement("div");
        t.className = "t";
        t.textContent = it.title || it.key;
        if (it.inBib || this.o.otherKeys.includes(it.key)) {
          const b = document.createElement("span");
          b.className = "badge";
          b.textContent = this.o.otherKeys.includes(it.key) ? "cited here" : "in bib";
          t.append(b);
        }
        const m = document.createElement("div");
        m.className = "m";
        const k = document.createElement("span");
        k.className = "k";
        k.textContent = it.key;
        m.append([it.authors, it.year].filter(Boolean).join(" · ") + (it.authors || it.year ? " · " : ""), k);
        li.append(t, m);
        return li;
      }),
    );
    this.highlight();
  }

  private highlight() {
    [...this.list.children].forEach((li, i) => li.setAttribute("aria-selected", String(i === this.sel)));
    (this.list.children[this.sel] as HTMLElement | undefined)?.scrollIntoView?.({ block: "nearest" });
  }

  private onKey(e: KeyboardEvent) {
    e.stopPropagation();
    if (e.key === "ArrowDown") {
      e.preventDefault();
      if (this.items.length) this.sel = (this.sel + 1) % this.items.length;
      this.highlight();
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      if (this.items.length) this.sel = (this.sel - 1 + this.items.length) % this.items.length;
      this.highlight();
    } else if (e.key === "Enter") {
      e.preventDefault();
      if (this.timer) {
        // Enter before the debounce fired: search now, then pick the first hit.
        clearTimeout(this.timer);
        this.timer = null;
        const q = this.input.value.trim();
        if (q) this.search(q).then(() => this.items.length && this.choose(0));
        return;
      }
      if (this.items.length) this.choose(this.sel);
    } else if (e.key === "Escape") {
      e.preventDefault();
      this.close(true);
    } else if (e.key === "Tab") {
      e.preventDefault();
    }
  }

  private choose(i: number) {
    const item = this.items[i];
    if (!item || this.closed) return;
    this.teardown();
    this.o.onChoose(item);
  }

  private teardown() {
    this.closed = true;
    if (this.timer) clearTimeout(this.timer);
    document.removeEventListener("mousedown", this.outside, true);
    this.host.remove();
    if (this.prevFocus?.isConnected) this.prevFocus.focus({ preventScroll: true });
  }

  close(notify: boolean) {
    if (this.closed) return;
    this.teardown();
    if (notify) this.o.onClose();
  }
}

function toast(text: string, dark: boolean) {
  const host = document.createElement("overleaf-zotero-toast");
  const root = host.attachShadow({ mode: "open" });
  const d = document.createElement("div");
  d.textContent = text;
  d.setAttribute("role", "status");
  d.style.cssText = `position:fixed;z-index:2147483000;right:16px;bottom:16px;max-width:420px;padding:8px 12px;
    border-radius:6px;font:13px system-ui,sans-serif;box-shadow:0 4px 16px rgba(0,0,0,.2);
    background:${dark ? "#1e2530" : "#fff"};color:${dark ? "#e8ecf2" : "#1b222c"};border:1px solid ${dark ? "#3a4554" : "#d0d5dd"}`;
  root.append(d);
  document.documentElement.append(host);
  setTimeout(() => host.remove(), 8000);
}
