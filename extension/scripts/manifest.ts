export type Target = "chrome" | "firefox";
export const TARGETS: Target[] = ["chrome", "firefox"];
export const GECKO_ID = "overleaf-zotero@arts-app-lab.github.io";

export function manifest(target: Target, version: string): Record<string, unknown> {
  const icons = { "16": "icons/16.png", "32": "icons/32.png", "48": "icons/48.png", "128": "icons/128.png" };
  const base: Record<string, unknown> = {
    manifest_version: 3,
    name: "Overleaf Zotero search",
    short_name: "Overleaf Zotero",
    version,
    description: "Search your Zotero library from \\cite{} in a self-hosted Overleaf (Ctrl+Space) and insert the key.",
    icons,
    action: { default_title: "Overleaf Zotero search: settings", default_icon: icons },
    options_ui: { page: "options.html", open_in_tab: true },
    permissions: ["storage", "scripting"],
    // No host access at install. The options page requests the user's own
    // Overleaf origin at runtime (permissions.request).
    optional_host_permissions: ["https://*/*", "http://*/*"],
    // Only for browsers that can't register the page script in the MAIN world.
    web_accessible_resources: [{ resources: ["page.js"], matches: ["https://*/*", "http://*/*"] }],
  };
  if (target === "chrome") {
    return { ...base, background: { service_worker: "background.js" }, minimum_chrome_version: "111" };
  }
  return {
    ...base,
    background: { scripts: ["background.js"] },
    browser_specific_settings: {
      gecko: { id: GECKO_ID, strict_min_version: "128.0", data_collection_permissions: { required: ["none"] } },
    },
  };
}
