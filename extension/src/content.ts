// Content script entry (isolated world). Registered by the background script
// only on /project/* pages of the Overleaf origins the user granted.

import { startContent } from "./content-core";
import { hotkeysFor, loadSettings } from "./settings";

(async () => {
  const s = await loadSettings();
  // API calls go out from here, the content script on the Overleaf page. In
  // Manifest V3 (Chrome and Firefox alike) a content script's fetch runs in the
  // page's context: same Origin, the Overleaf session cookie, page CORS rules,
  // which is what /mcp/zotero requires. Never move these calls to the
  // background script: it sends the extension's Origin and gets a 403.
  // (Firefox's content.fetch is MV2-only and not needed.)
  const pageFetch = fetch.bind(window);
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
