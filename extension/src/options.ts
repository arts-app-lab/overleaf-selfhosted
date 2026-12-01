import { parseHotkey } from "./hotkey";
import { loadSettings, normalizeOrigin, originPattern, type Settings } from "./settings";

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const originsEl = $<HTMLTextAreaElement>("origins");
const altEl = $<HTMLInputElement>("alt");
const statusEl = $<HTMLDivElement>("status");

function show(text: string, err = false) {
  statusEl.textContent = text;
  statusEl.className = err ? "err" : "";
}

loadSettings().then((s) => {
  originsEl.value = s.origins.join("\n");
  altEl.value = s.altHotkey;
});

$("save").addEventListener("click", () => {
  let origins: string[];
  try {
    origins = [...new Set(originsEl.value.split(/\s+/).filter(Boolean).map(normalizeOrigin))];
  } catch (e) {
    return show((e as Error).message, true);
  }
  if (!origins.length) return show("Enter your Overleaf URL, e.g. https://overleaf.example.com", true);
  const alt = altEl.value.trim();
  if (alt && !parseHotkey(alt)) return show(`Can't use "${alt}" as a shortcut. Use a modifier, e.g. Alt+Z or Ctrl+Shift+K.`, true);
  // permissions.request must be called directly from the click (user gesture).
  chrome.permissions.request({ origins: origins.map(originPattern) }).then(
    async (granted) => {
      if (!granted) return show("Permission not granted. Click Save again and choose Allow.", true);
      const s: Settings = { origins, altHotkey: alt };
      await chrome.storage.sync.set(s);
      const r = (await chrome.runtime.sendMessage({ type: "sync" })) as { registered?: string[]; error?: string };
      if (r?.error) return show(`Saved, but registering failed: ${r.error}`, true);
      show(`Saved. Active on: ${(r?.registered ?? origins).join(", ")}\nReload any open Overleaf project tab, then press Ctrl+Space inside \\cite{}.`);
    },
    (e) => show(String(e), true),
  );
});
