// Test page logic: a real CodeMirror 6 editor, optionally with a copy of
// Overleaf's third-party extension hook, plus the extension's content-script
// logic wired to a mock of the /mcp/zotero API contract.
import { Compartment, EditorState, type Extension } from "@codemirror/state";
import { startContent } from "../../src/content-core";
import { handle, library } from "./mock-api";

export interface CMViewModule {
  EditorView: any;
  ViewPlugin: any;
}

export { PROJECT_ID } from "./mock-api";

export interface Call {
  method: string;
  path: string;
  query: Record<string, string>;
  body: unknown;
  headers: Record<string, string>;
  credentials?: string;
}

function mockFetch(linked: boolean, calls: Call[]) {
  const lib = library();
  return async (input: string, init: RequestInit = {}) => {
    const url = new URL(input, location.href);
    const headers = (init.headers ?? {}) as Record<string, string>;
    const body = init.body ? JSON.parse(String(init.body)) : null;
    const method = init.method ?? "GET";
    calls.push({ method, path: url.pathname, query: Object.fromEntries(url.searchParams), body, headers, credentials: init.credentials });
    const r =
      url.origin !== location.origin
        ? { status: 400, body: { error: "cross-origin call in test" } }
        : handle(lib, linked, { method, url, headers, body, authed: init.credentials === "include" });
    return new Response(JSON.stringify(r.body), { status: r.status, headers: { "Content-Type": "application/json" } });
  };
}

/** Same shape as overleaf/services/web/.../third-party-extensions.ts. */
function overleafHook(cm: CMViewModule): Extension {
  const conf = new Compartment();
  const fire = (extensions: Extension[]) =>
    window.dispatchEvent(new CustomEvent("UNSTABLE_editor:extensions", { detail: { CodeMirror: { ...cm, EditorState }, extensions } }));
  const extensions: Extension[] = [];
  fire(extensions);
  const loaded = cm.ViewPlugin.define((view: any) => {
    const listener = () => {
      const exts: Extension[] = [];
      fire(exts);
      view.dispatch({ effects: conf.reconfigure(exts) });
    };
    window.addEventListener("editor:extension-loaded", listener);
    return { destroy: () => window.removeEventListener("editor:extension-loaded", listener) };
  });
  return [conf.of(extensions), loaded];
}

export function setup(cm: CMViewModule) {
  const params = new URLSearchParams(location.search);
  const hook = params.get("hook") === "1";
  const linked = params.get("linked") !== "0";
  const calls: Call[] = [];
  const view = new cm.EditorView({
    state: EditorState.create({ doc: params.get("doc") ?? "", extensions: hook ? [overleafHook(cm)] : [] }),
    parent: document.getElementById("editor")!,
  });
  // ?content=0: the real extension provides the content script (packed test).
  if (params.get("content") !== "0") startContent({ fetch: mockFetch(linked, calls) as any, hotkeys: ["Ctrl+Space", "Alt+Z"] });
  Object.assign(window, { __view: view, __calls: calls });
}
