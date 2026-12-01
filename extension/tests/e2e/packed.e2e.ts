// Loads the built Chrome extension (dist/chrome) into Chromium and drives it
// end to end: background registers the scripts for the configured origin,
// the content script calls the API with the session cookie, the page script
// edits a real CodeMirror 6 editor. Host access is pre-granted by patching
// the copied manifest, since a permission prompt can't be clicked headless.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium, type BrowserContext } from "playwright";
import { build } from "../../scripts/build";
import { PROJECT_ID, handle, library } from "./mock-api";

let server: ReturnType<typeof Bun.serve>;
let ctx: BrowserContext;
let tmp: string;
const apiCalls: { method: string; path: string; body: any; cookie: string; origin: string | null; site: string | null }[] = [];

beforeAll(async () => {
  const { dirs } = await build();
  tmp = mkdtempSync(join(tmpdir(), "ozx-"));
  const ext = join(tmp, "ext");
  cpSync(dirs.chrome!, ext, { recursive: true });
  const m = JSON.parse(readFileSync(join(ext, "manifest.json"), "utf8"));
  m.host_permissions = ["http://localhost/*"];
  writeFileSync(join(ext, "manifest.json"), JSON.stringify(m));

  const r = await Bun.build({ entrypoints: [join(import.meta.dir, "harness-legacy.ts")], target: "browser", format: "iife" });
  if (!r.success) throw new Error(r.logs.join("\n"));
  const harness = await r.outputs[0]!.text();
  const lib = library();
  server = Bun.serve({
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      if (url.pathname === "/harness.js") return new Response(harness, { headers: { "Content-Type": "text/javascript" } });
      if (url.pathname.startsWith("/mcp/zotero/")) {
        const cookie = req.headers.get("cookie") ?? "";
        const body = req.method === "POST" ? await req.json() : null;
        apiCalls.push({ method: req.method, path: url.pathname, body, cookie, origin: req.headers.get("origin"), site: req.headers.get("sec-fetch-site") });
        const out = handle(lib, true, {
          method: req.method,
          url,
          headers: Object.fromEntries(req.headers),
          body,
          authed: cookie.includes("overleaf_session2=test"),
        });
        return Response.json(out.body, { status: out.status });
      }
      if (url.pathname === `/project/${PROJECT_ID}`)
        return new Response(
          `<!doctype html><html><head><meta charset="utf-8"><title>p</title></head><body>
          <div id="editor" style="height:300px"></div><script src="/harness.js"></script></body></html>`,
          { headers: { "Content-Type": "text/html" } },
        );
      return new Response("not found", { status: 404 });
    },
  });
  try {
    ctx = await chromium.launchPersistentContext(join(tmp, "profile"), {
      channel: "chromium",
      headless: true,
      args: [`--disable-extensions-except=${ext}`, `--load-extension=${ext}`],
    });
  } catch (e) {
    throw new Error(`Can't launch Chromium with extensions (${(e as Error).message.split("\n")[0]}). Next step: cd extension && bunx playwright install chromium`);
  }
});

afterAll(async () => {
  await ctx?.close();
  server?.stop(true);
  if (tmp) rmSync(tmp, { recursive: true, force: true });
});

test("packed Chrome extension: options page, registration, cite flow against the API", async () => {
  const sw = ctx.serviceWorkers()[0] ?? (await ctx.waitForEvent("serviceworker"));
  const extId = new URL(sw.url()).host;

  const options = await ctx.newPage();
  await options.goto(`chrome-extension://${extId}/options.html`);
  expect(await options.locator("h1").textContent()).toContain("Zotero");
  await options.close();

  const origin = `http://localhost:${server.port}`;
  await sw.evaluate(async (o) => {
    await chrome.storage.sync.set({ origins: [o], altHotkey: "Alt+Z" });
  }, origin);
  for (let i = 0; i < 50; i++) {
    const n = await sw.evaluate(() => chrome.scripting.getRegisteredContentScripts().then((s) => s.length));
    if (n === 2) break;
    await Bun.sleep(100);
  }
  const regs = await sw.evaluate(() => chrome.scripting.getRegisteredContentScripts());
  expect(regs.map((r) => r.id).sort()).toEqual(["overleaf-zotero-content", "overleaf-zotero-page"]);
  expect(regs.find((r) => r.id === "overleaf-zotero-page")!.world).toBe("MAIN");
  expect(regs[0]!.matches).toEqual(["http://localhost/project/*"]);

  await ctx.addCookies([{ name: "overleaf_session2", value: "test", url: origin }]);
  const page = await ctx.newPage();
  await page.goto(`${origin}/project/${PROJECT_ID}?hook=1&content=0&doc=${encodeURIComponent("See \\cite{}")}`);
  await page.waitForFunction(() => document.documentElement.hasAttribute("data-overleaf-zotero-page"));
  await page.click(".cm-content");
  await page.keyboard.press("Control+End");
  await page.keyboard.press("ArrowLeft");
  // The content script loads at document_idle and handshakes; retry the hotkey until the popup shows.
  const input = page.locator("overleaf-zotero-popup input");
  for (let i = 0; i < 20 && !(await input.count()); i++) {
    await page.keyboard.press("Control+Space");
    await page.waitForTimeout(150);
  }
  await input.fill("texbook");
  await page.locator('overleaf-zotero-popup li[data-key="knuth86"]').waitFor();
  await page.keyboard.press("Enter");
  await page.waitForFunction(() => (window as any).__view.state.doc.toString() === "See \\cite{knuth86}");
  for (let i = 0; i < 50 && !apiCalls.some((c) => c.path === "/mcp/zotero/cite"); i++) await Bun.sleep(100);
  const cite = apiCalls.find((c) => c.path === "/mcp/zotero/cite")!;
  expect(cite.method).toBe("POST");
  expect(cite.body).toEqual({ projectId: PROJECT_ID, key: "knuth86" });
  expect(cite.cookie).toContain("overleaf_session2=test");
  // Sent from the page's context (content script), not the extension's: the
  // real API rejects a chrome-extension:// Origin with 403.
  for (const c of apiCalls) {
    expect(c.origin === null || c.origin === origin).toBe(true);
    expect(c.site).toBe("same-origin");
  }
  expect(cite.origin).toBe(origin); // POSTs always carry Origin
}, 60000);
