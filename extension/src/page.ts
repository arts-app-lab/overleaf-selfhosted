// Runs in the page's own JavaScript world (not the extension's isolated
// world) so it can reach Overleaf's CodeMirror 6 EditorView. It owns the
// hotkey, reads the cursor context, and applies the insertion. The popup and
// the network calls live in the content script; the two talk over
// window.postMessage with a nonce chosen by the content script.
//
// How the EditorView is found, in order:
//  1. Overleaf's (unstable) third-party extension hook: it dispatches
//     "UNSTABLE_editor:extensions" with { CodeMirror, extensions }; we push a
//     ViewPlugin that records each view, and fire "editor:extension-loaded"
//     so an editor that already exists reconfigures and picks it up.
//  2. CodeMirror's own DOM back-references: `.cm-content` carries `cmView`
//     (@codemirror/view <= 6.38, DocView.view) or `cmTile` (>= 6.39,
//     DocTile.view / tile.root.view). This is what EditorView.findFromDOM uses.
//  3. No view at all: read the caret from the DOM selection and insert with
//     document.execCommand("insertText"), which CodeMirror picks up as input.

import { computeInsert, findCiteContext, SCAN_LIMIT, type CiteContext } from "./cite-context";
import { matchHotkey, parseHotkey, type Hotkey } from "./hotkey";
import { PAGE_SRC, isContentMessage, type Coords, type PageToContent } from "./protocol";

/* Minimal structural types for the bits of CodeMirror we touch. */
interface CMState {
  doc: { length: number; sliceString(from: number, to: number): string };
  selection: { main: { head: number; empty: boolean } };
}
interface CMView {
  state: CMState;
  dom: HTMLElement;
  contentDOM: HTMLElement;
  hasFocus: boolean;
  dispatch(spec: unknown): void;
  focus(): void;
  coordsAtPos(pos: number, side?: number): { left: number; top: number; bottom: number } | null;
}
interface CodeMirrorExports {
  ViewPlugin?: { define(create: (view: CMView) => { destroy?(): void }): unknown };
  EditorView?: { findFromDOM?(dom: HTMLElement): CMView | null };
}

declare global {
  interface Window {
    __overleafZoteroPage?: { views: Set<CMView>; findView(): CMView | null };
  }
}

(() => {
  if (window.__overleafZoteroPage) return; // injected twice (e.g. MAIN world + fallback)
  // Lets the content script (other world, same DOM) see that we're running.
  document.documentElement.setAttribute("data-overleaf-zotero-page", "");

  const views = new Set<CMView>();
  let CM: CodeMirrorExports | null = null;
  let nonce: string | null = null;
  let hotkeys: { primary: Hotkey | null; alt: Hotkey | null } = { primary: parseHotkey("Ctrl+Space"), alt: null };

  interface Pending {
    view: CMView | null;
    range: Range | null;
    editable: HTMLElement | null;
  }
  let pending: Pending | null = null;

  const post = (msg: PageToContent) => window.postMessage(msg, window.location.origin);

  // 1. Overleaf's extension hook.
  window.addEventListener("UNSTABLE_editor:extensions", (evt) => {
    const detail = (evt as CustomEvent).detail as { CodeMirror?: CodeMirrorExports; extensions?: unknown[] } | null;
    if (!detail?.CodeMirror || !Array.isArray(detail.extensions)) return;
    CM = detail.CodeMirror;
    const VP = CM.ViewPlugin;
    if (!VP) return;
    detail.extensions.push(
      VP.define((view) => {
        views.add(view);
        return { destroy: () => views.delete(view) };
      }),
    );
  });
  // Ask an editor that is already mounted to re-run the hook.
  const nudge = () => window.dispatchEvent(new Event("editor:extension-loaded"));
  nudge();
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", nudge, { once: true });

  // 2. DOM back-references.
  function viewFromDOM(editor: Element | null): CMView | null {
    if (!editor) return null;
    const root = (editor.closest(".cm-editor") ?? editor) as HTMLElement;
    try {
      const fromCM = CM?.EditorView?.findFromDOM?.(root);
      if (fromCM) return fromCM;
    } catch {
      /* ignore */
    }
    const content = root.querySelector(".cm-content") as (HTMLElement & Record<string, any>) | null;
    if (!content) return null;
    const v = content.cmView;
    const t = content.cmTile;
    const view = v?.rootView?.view ?? v?.view ?? t?.root?.view ?? t?.view ?? null;
    return view && typeof view.dispatch === "function" ? (view as CMView) : null;
  }

  function findView(): CMView | null {
    const live = [...views].filter((v) => v.dom.isConnected);
    const focused = live.find((v) => v.hasFocus);
    if (focused) return focused;
    const active = document.activeElement;
    const fromActive = active?.closest?.(".cm-editor") ? viewFromDOM(active) : null;
    if (fromActive) return fromActive;
    if (live.length) return live[0]!;
    return viewFromDOM(document.querySelector(".cm-editor"));
  }
  window.__overleafZoteroPage = { views, findView };

  function isDark(el: Element | null): boolean {
    if (!el) return false;
    const m = /rgba?\((\d+),\s*(\d+),\s*(\d+)/.exec(getComputedStyle(el).backgroundColor);
    if (!m) return false;
    const [r, g, b] = [m[1], m[2], m[3]].map(Number) as [number, number, number];
    return 0.2126 * r + 0.7152 * g + 0.0722 * b < 128;
  }

  function contextFromView(view: CMView): { ctx: CiteContext | null; text: string; pos: number; base: number } {
    const head = view.state.selection.main.head;
    const base = Math.max(0, head - SCAN_LIMIT);
    const text = view.state.doc.sliceString(base, Math.min(view.state.doc.length, head + SCAN_LIMIT));
    const pos = head - base;
    return { ctx: findCiteContext(text, pos), text, pos, base };
  }

  /** DOM fallback: text of the caret's line and the caret offset in it. */
  function contextFromDOM(): { ctx: CiteContext | null; text: string; pos: number; range: Range; line: Element } | null {
    const sel = window.getSelection();
    if (!sel || !sel.rangeCount) return null;
    const range = sel.getRangeAt(0);
    const node = range.startContainer;
    const el = node.nodeType === Node.ELEMENT_NODE ? (node as Element) : node.parentElement;
    const line = el?.closest(".cm-line");
    if (!line) return null;
    const pre = document.createRange();
    pre.setStart(line, 0);
    pre.setEnd(range.startContainer, range.startOffset);
    const pos = pre.toString().length;
    const text = line.textContent ?? "";
    return { ctx: findCiteContext(text, pos), text, pos, range: range.cloneRange(), line };
  }

  function coordsOf(view: CMView | null, pos: number, range: Range | null): Coords {
    const c = view?.coordsAtPos(pos);
    if (c) return { left: c.left, top: c.top, bottom: c.bottom };
    const r = range?.getBoundingClientRect();
    if (r && (r.width || r.height || r.left)) return { left: r.left, top: r.top, bottom: r.bottom };
    return { left: window.innerWidth / 3, top: window.innerHeight / 3, bottom: window.innerHeight / 3 + 18 };
  }

  window.addEventListener(
    "keydown",
    (e) => {
      if (!nonce || e.repeat) return;
      const isPrimary = matchHotkey(e, hotkeys.primary);
      const isAlt = !isPrimary && matchHotkey(e, hotkeys.alt);
      if (!isPrimary && !isAlt) return;
      const target = e.target as Element | null;
      if (!target?.closest?.(".cm-editor")) return;

      const view = findView();
      let ctx: CiteContext | null;
      let coords: Coords;
      if (view) {
        const r = contextFromView(view);
        ctx = r.ctx;
        coords = coordsOf(view, r.base + r.pos, null);
        pending = { view, range: null, editable: null };
      } else {
        const r = contextFromDOM();
        if (!r) return;
        ctx = r.ctx;
        coords = coordsOf(null, 0, r.range);
        pending = { view: null, range: r.range, editable: r.line.closest(".cm-content") as HTMLElement | null };
      }
      // Ctrl+Space outside a cite stays Overleaf's autocomplete.
      if (!ctx && isPrimary) {
        pending = null;
        return;
      }
      e.preventDefault();
      e.stopImmediatePropagation();
      post({
        src: PAGE_SRC,
        type: "open",
        nonce,
        partial: ctx?.partial ?? "",
        otherKeys: ctx?.otherKeys ?? [],
        inCite: !!ctx,
        coords,
        dark: isDark(target.closest(".cm-editor")),
        via: view ? "codemirror" : "dom",
      });
    },
    true,
  );

  function insertWithView(view: CMView, key: string): boolean {
    const { ctx, text, pos, base } = contextFromView(view);
    const ed = computeInsert(text, pos, key, ctx);
    view.dispatch({
      changes: { from: base + ed.from, to: base + ed.to, insert: ed.insert },
      selection: { anchor: base + ed.cursor },
      scrollIntoView: true,
      userEvent: "input.complete",
    });
    view.focus();
    return true;
  }

  function insertWithDOM(p: Pending, key: string): boolean {
    p.editable?.focus();
    const sel = window.getSelection();
    if (!sel) return false;
    if (p.range) {
      sel.removeAllRanges();
      sel.addRange(p.range);
    }
    const r = contextFromDOM();
    if (!r) return false;
    const ed = computeInsert(r.text, r.pos, key, r.ctx);
    // Select [ed.from, ed.to) relative to the caret, then type over it.
    for (let i = 0; i < r.pos - ed.from; i++) sel.modify("move", "backward", "character");
    for (let i = 0; i < ed.to - ed.from; i++) sel.modify("extend", "forward", "character");
    return document.execCommand("insertText", false, ed.insert);
  }

  window.addEventListener("message", (e) => {
    if (e.source !== window || !isContentMessage(e.data)) return;
    const m = e.data;
    if (m.type === "init") {
      if (nonce && m.nonce !== nonce) return; // first content script wins
      nonce = m.nonce;
      hotkeys = { primary: parseHotkey(m.hotkeys[0] ?? ""), alt: parseHotkey(m.hotkeys[1] ?? "") };
      return;
    }
    if (!nonce || m.nonce !== nonce) return;
    if (m.type === "close") {
      const v = pending?.view ?? findView();
      if (v) v.focus();
      else pending?.editable?.focus();
      pending = null;
    } else if (m.type === "insert") {
      const p = pending ?? { view: findView(), range: null, editable: null };
      let ok = false;
      let via = "none";
      try {
        const v = p.view && p.view.dom.isConnected ? p.view : findView();
        if (v) {
          ok = insertWithView(v, m.key);
          via = "codemirror";
        } else {
          ok = insertWithDOM(p, m.key);
          via = "execCommand";
        }
      } catch (err) {
        console.warn("[overleaf-zotero] insert failed", err);
      }
      pending = null;
      post({ src: PAGE_SRC, type: "inserted", nonce, id: m.id, ok, via });
    }
  });

  post({ src: PAGE_SRC, type: "ready" });
})();

export {};
