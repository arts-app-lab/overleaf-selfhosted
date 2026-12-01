import { describe, expect, test } from "bun:test";
import { LINK_HINT, ZoteroApi, ApiError, projectIdFromPath } from "../src/api";
import { hotkeysFor, normalizeOrigin, originPattern, projectPattern } from "../src/settings";
import { manifest } from "../scripts/manifest";

describe("settings", () => {
  test("normalizeOrigin", () => {
    expect(normalizeOrigin("overleaf.example.com")).toBe("https://overleaf.example.com");
    expect(normalizeOrigin("https://overleaf.example.com/project/abc")).toBe("https://overleaf.example.com");
    expect(normalizeOrigin("localhost:8600")).toBe("http://localhost:8600");
    expect(() => normalizeOrigin("")).toThrow();
    expect(() => normalizeOrigin("ftp://x")).toThrow();
  });
  test("patterns", () => {
    expect(originPattern("http://localhost:8600")).toBe("http://localhost/*");
    expect(projectPattern("https://overleaf.example.com")).toBe("https://overleaf.example.com/project/*");
  });
  test("hotkeys", () => {
    expect(hotkeysFor({ origins: [], altHotkey: "Alt+Z" })).toEqual(["Ctrl+Space", "Alt+Z"]);
    expect(hotkeysFor({ origins: [], altHotkey: "" })).toEqual(["Ctrl+Space"]);
  });
  test("projectIdFromPath", () => {
    expect(projectIdFromPath("/project/0123456789abcdef01234567")).toBe("0123456789abcdef01234567");
    expect(projectIdFromPath("/project/0123456789abcdef01234567/detacher")).toBe("0123456789abcdef01234567");
    expect(projectIdFromPath("/project")).toBeNull();
    expect(projectIdFromPath("/project/xyz")).toBeNull();
  });
});

describe("api client", () => {
  const calls: { url: string; init?: RequestInit }[] = [];
  const fake = (status: number, body: unknown) => async (url: string, init?: RequestInit) => {
    calls.push({ url, init });
    return new Response(JSON.stringify(body), { status });
  };
  test("search sends the contract's query and header", async () => {
    const api = new ZoteroApi("https://o.example", "p1", fake(200, { results: [{ key: "k" }] }));
    const r = await api.search("knuth art", 20);
    expect(r[0]!.key).toBe("k");
    const c = calls.at(-1)!;
    expect(c.url).toBe("https://o.example/mcp/zotero/search?projectId=p1&q=knuth+art&limit=20");
    expect(c.init?.credentials).toBe("include");
    expect((c.init?.headers as Record<string, string>)["X-Requested-With"]).toBe("overleaf-zotero");
  });
  test("cite POSTs JSON", async () => {
    const api = new ZoteroApi("https://o.example", "p1", fake(200, { key: "k", added: true }));
    expect(await api.cite("k")).toEqual({ key: "k", added: true });
    const c = calls.at(-1)!;
    expect(c.init?.method).toBe("POST");
    expect(JSON.parse(String(c.init?.body))).toEqual({ projectId: "p1", key: "k" });
  });
  test("404 maps to the link hint", async () => {
    const api = new ZoteroApi("https://o.example", "p1", fake(404, { error: "project not linked" }));
    const e = await api.search("x").catch((x) => x);
    expect(e).toBeInstanceOf(ApiError);
    expect(e.hint).toBe(LINK_HINT);
  });
  test("401 maps to sign-in hint", async () => {
    const api = new ZoteroApi("https://o.example", "p1", fake(401, { error: "not signed in" }));
    expect((await api.status().catch((x) => x)).status).toBe(401);
  });
});

describe("manifest", () => {
  test("no broad host permissions at install", () => {
    for (const t of ["chrome", "firefox"] as const) {
      const m = manifest(t, "1.2.3");
      expect(m.host_permissions).toBeUndefined();
      expect(m.content_scripts).toBeUndefined();
      expect(m.manifest_version).toBe(3);
      expect(m.version).toBe("1.2.3");
    }
  });
  test("firefox has a gecko id, chrome a service worker", () => {
    expect((manifest("firefox", "1").browser_specific_settings as any).gecko.id).toContain("@");
    expect((manifest("chrome", "1").background as any).service_worker).toBe("background.js");
  });
});
