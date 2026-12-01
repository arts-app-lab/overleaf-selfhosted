// Content script entry (isolated world). Registered by the background script
// only on /project/* pages of the Overleaf origins the user granted.

import { startContent } from "./content-core";
import { hotkeysFor, loadSettings } from "./settings";

declare const content: { fetch?: typeof fetch } | undefined;

(async () => {
  const s = await loadSettings();
  // Firefox: content.fetch runs in the page's context, so the request is
  // same-origin and carries the Overleaf session cookie like a page request.
  const pageFetch = typeof content !== "undefined" && content?.fetch ? content.fetch.bind(content) : fetch.bind(window);
  // The MAIN-world page script (document_start) normally ran already; if the
  // browser couldn't register it there, inject it as a <script> tag instead.
  if (!document.documentElement.hasAttribute("data-overleaf-zotero-page")) {
    const s2 = document.createElement("script");
    s2.src = chrome.runtime.getURL("page.js");
    s2.onload = () => s2.remove();
    document.documentElement.append(s2);
  }
  startContent({ fetch: pageFetch, hotkeys: hotkeysFor(s) });
})();
