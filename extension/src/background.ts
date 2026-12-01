// Background (service worker on Chrome/Edge, event page on Firefox).
// Keeps the registered content scripts in sync with the Overleaf origins the
// user configured AND granted. Nothing runs on any site until then.

import { loadSettings, originPattern, projectPattern } from "./settings";

const PAGE_ID = "overleaf-zotero-page";
const CONTENT_ID = "overleaf-zotero-content";

export async function syncContentScripts(): Promise<{ registered: string[]; mainWorld: boolean }> {
  const s = await loadSettings();
  const granted: string[] = [];
  for (const o of s.origins) {
    try {
      if (await chrome.permissions.contains({ origins: [originPattern(o)] })) granted.push(o);
    } catch {
      /* bad origin in storage */
    }
  }
  const existing = await chrome.scripting.getRegisteredContentScripts({ ids: [PAGE_ID, CONTENT_ID] }).catch(() => []);
  if (existing.length) await chrome.scripting.unregisterContentScripts({ ids: existing.map((x) => x.id) });
  if (!granted.length) return { registered: [], mainWorld: false };
  const matches = [...new Set(granted.map(projectPattern))];
  let mainWorld = true;
  try {
    await chrome.scripting.registerContentScripts([
      { id: PAGE_ID, matches, js: ["page.js"], runAt: "document_start", world: "MAIN" as chrome.scripting.ExecutionWorld, persistAcrossSessions: true },
    ]);
  } catch (e) {
    // Older browsers without world: "MAIN" for registered scripts: the content
    // script falls back to a <script src=page.js> tag.
    console.warn("[overleaf-zotero] MAIN-world registration failed, using script tag", e);
    mainWorld = false;
  }
  await chrome.scripting.registerContentScripts([
    { id: CONTENT_ID, matches, js: ["content.js"], runAt: "document_idle", persistAcrossSessions: true },
  ]);
  return { registered: granted, mainWorld };
}

chrome.runtime.onInstalled.addListener((details) => {
  syncContentScripts().catch(console.error);
  if (details.reason === "install") chrome.runtime.openOptionsPage();
});
chrome.runtime.onStartup?.addListener(() => void syncContentScripts().catch(console.error));
chrome.permissions.onAdded.addListener(() => void syncContentScripts().catch(console.error));
chrome.permissions.onRemoved.addListener(() => void syncContentScripts().catch(console.error));
chrome.storage.onChanged.addListener((_c, area) => {
  if (area === "sync") void syncContentScripts().catch(console.error);
});
chrome.action?.onClicked.addListener(() => void chrome.runtime.openOptionsPage());
chrome.runtime.onMessage.addListener((msg, _sender, reply) => {
  if (msg?.type === "sync") {
    syncContentScripts().then(reply, (e) => reply({ error: String(e) }));
    return true;
  }
  return false;
});
