// Integration test: a real CodeMirror 6 editor in headless Chromium, the
// extension's page script and content-script logic, and a mock of the
// /mcp/zotero API. Run with `bun run extension:test` (or `--e2e`).
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { chromium, type Browser, type Page } from "playwright";
import { build } from "../../scripts/build";
import { PROJECT_ID } from "./mock-api";

let server: ReturnType<typeof Bun.serve>;
let browser: Browser;
const assets: Record<string, string> = {};

beforeAll(async () => {
  const { dirs } = await build();
  assets["page.js"] = await Bun.file(join(dirs.chrome!, "page.js")).text();
  for (const name of ["harness-legacy", "harness-tiles"]) {
    const r = await Bun.build({ entrypoints: [join(import.meta.dir, `${name}.ts`)], target: "browser", format: "iife" });
    if (!r.success) throw new Error(r.logs.join("\n"));
    assets[`${name}.js`] = await r.outputs[0]!.text();
  }
  server = Bun.serve({
    port: 0,
    fetch(req) {
      const u = new URL(req.url);
      const asset = u.pathname.slice(1);
      if (assets[asset]) return new Response(assets[asset], { headers: { "Content-Type": "text/javascript" } });
      if (!u.pathname.startsWith(`/project/${PROJECT_ID}`)) return new Response("not found", { status: 404 });
      const harness = u.searchParams.get("cm") === "tiles" ? "harness-tiles.js" : "harness-legacy.js";
      const late = u.searchParams.get("late") === "1";
      const scripts = late ? [harness, "page.js"] : ["page.js", harness];
      return new Response(
        `<!doctype html><html><head><meta charset="utf-8"><title>test</title>
        <style>body{margin:0;font:14px sans-serif} #editor{height:400px;border:1px solid #ccc}</style></head>
        <body><div id="editor"></div>${scripts.map((s) => `<script src="/${s}"></script>`).join("")}</body></html>`,
        { headers: { "Content-Type": "text/html" } },
      );
    },
  });
  try {
    browser = await chromium.launch();
  } catch (e) {
    throw new Error(`Can't launch Chromium (${(e as Error).message.split("\n")[0]}). Next step: cd extension && bunx playwright install chromium-headless-shell`);
  }
});

afterAll(async () => {
  await browser?.close();
  server?.stop(true);
});

async function open(params: Record<string, string>): Promise<Page> {
  const page = await browser.newPage();
  page.on("pageerror", (e) => console.error("pageerror:", e.message));
  const q = new URLSearchParams(params);
  await page.goto(`http://localhost:${server.port}/project/${PROJECT_ID}?${q}`);
  await page.waitForFunction(() => (window as any).__view && document.documentElement.hasAttribute("data-overleaf-zotero-page"));
  await page.click(".cm-content");
  await page.keyboard.press("Control+End");
  return page;
}

const doc = (p: Page) => p.evaluate(() => (window as any).__view.state.doc.toString() as string);
const head = (p: Page) => p.evaluate(() => (window as any).__view.state.selection.main.head as number);
const calls = (p: Page) => p.evaluate(() => (window as any).__calls as { method: string; path: string; body: any; query: any }[]);
const popupInput = (p: Page) => p.locator("overleaf-zotero-popup input");

async function citeFlow(page: Page) {
  await page.keyboard.type("As shown in \\cite{}");
  await page.keyboard.press("ArrowLeft");
  await page.keyboard.press("Control+Space");
  // The popup is created by the content script when the page script's "open"
  // message arrives (a postMessage task after the keydown), so wait for it:
  // a one-shot isVisible() here raced that message on slow CI runners.
  await popupInput(page).waitFor({ state: "visible" });
  await popupInput(page).fill("knuth literate");
  await page.locator('overleaf-zotero-popup li[data-key="knuth84"]').waitFor();
  await page.keyboard.press("Enter");
  await page.waitForFunction(() => (window as any).__view.state.doc.toString().includes("knuth84"));
  expect(await doc(page)).toBe("As shown in \\cite{knuth84}");
  expect(await head(page)).toBe("As shown in \\cite{knuth84".length);
  expect(await popupInput(page).count()).toBe(0);
  await page.waitForFunction(() => (window as any).__calls.some((c: any) => c.path === "/mcp/zotero/cite"));
  const cite = (await calls(page)).find((c) => c.path === "/mcp/zotero/cite")!;
  expect(cite.method).toBe("POST");
  expect(cite.body).toEqual({ projectId: PROJECT_ID, key: "knuth84" });
  const search = (await calls(page)).find((c) => c.path === "/mcp/zotero/search")!;
  expect(search.query).toEqual({ projectId: PROJECT_ID, q: "knuth literate", limit: "20" });
}

describe("cite search in a CodeMirror 6 editor", () => {
  test("Overleaf extension hook (page script first, like document_start)", async () => {
    const page = await open({ hook: "1" });
    await citeFlow(page);
    expect(await page.evaluate(() => (window as any).__overleafZoteroPage.views.size)).toBe(1);
    await page.close();
  });

  test("Overleaf extension hook, editor mounted before the page script", async () => {
    const page = await open({ hook: "1", late: "1" });
    await citeFlow(page);
    expect(await page.evaluate(() => (window as any).__overleafZoteroPage.views.size)).toBe(1);
    await page.close();
  });

  test("no hook: finds the view through cmView (@codemirror/view 6.38, Overleaf's version)", async () => {
    const page = await open({});
    await citeFlow(page);
    expect(await page.evaluate(() => (window as any).__overleafZoteroPage.views.size)).toBe(0);
    await page.close();
  });

  test("no hook: finds the view through cmTile (@codemirror/view 6.39+)", async () => {
    const page = await open({ cm: "tiles" });
    await citeFlow(page);
    await page.close();
  });

  test("multi-key: adds after a comma, keyboard navigation, partial key as query", async () => {
    const page = await open({ hook: "1", doc: "\\citep[p.~3]{lamport94, knu}" });
    await page.keyboard.press("ArrowLeft"); // cursor after "knu"
    await page.keyboard.press("Control+Space");
    expect(await popupInput(page).inputValue()).toBe("knu");
    await page.locator('overleaf-zotero-popup li[data-key="knuth86"]').waitFor();
    // results: knuth84, knuth86 -> ArrowDown selects knuth86
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("Enter");
    await page.waitForFunction(() => (window as any).__view.state.doc.toString().includes("knuth86"));
    expect(await doc(page)).toBe("\\citep[p.~3]{lamport94, knuth86}");
    // Now add a third key after a comma.
    await page.keyboard.type(",");
    await page.keyboard.press("Control+Space");
    await popupInput(page).fill("attention");
    await page.locator('overleaf-zotero-popup li[data-key="vaswani2017"]').waitFor();
    await page.keyboard.press("Enter");
    await page.waitForFunction(() => (window as any).__view.state.doc.toString().includes("vaswani2017"));
    expect(await doc(page)).toBe("\\citep[p.~3]{lamport94, knuth86,vaswani2017}");
    await page.close();
  });

  test("Esc closes and returns focus; Ctrl+Space outside a cite is left alone", async () => {
    const page = await open({ hook: "1", doc: "\\cite{}" });
    await page.keyboard.press("ArrowLeft");
    await page.keyboard.press("Control+Space");
    await popupInput(page).waitFor();
    await page.keyboard.press("Escape");
    expect(await popupInput(page).count()).toBe(0);
    await page.keyboard.type("x");
    expect(await doc(page)).toBe("\\cite{x}");
    await page.keyboard.press("End");
    await page.keyboard.type(" text");
    await page.keyboard.press("Control+Space");
    await page.waitForTimeout(200);
    expect(await popupInput(page).count()).toBe(0);
    await page.close();
  });

  test("alternative hotkey (Alt+Z) outside a cite inserts \\cite{key}", async () => {
    const page = await open({ hook: "1", doc: "See " });
    await page.keyboard.press("Alt+KeyZ");
    await popupInput(page).fill("1994");
    await page.locator('overleaf-zotero-popup li[data-key="lamport94"]').waitFor();
    expect(await page.locator('overleaf-zotero-popup li[data-key="lamport94"] .badge').textContent()).toBe("in bib");
    await page.keyboard.press("Enter");
    await page.waitForFunction(() => (window as any).__view.state.doc.toString().includes("lamport94"));
    expect(await doc(page)).toBe("See \\cite{lamport94}");
    await page.close();
  });

  test("project not linked: shows the link hint inline", async () => {
    const page = await open({ hook: "1", linked: "0", doc: "\\cite{}" });
    await page.keyboard.press("ArrowLeft");
    await page.keyboard.press("Control+Space");
    // The status text arrives after an async status() call: wait for it, don't snapshot.
    await page.waitForFunction(() =>
      document.querySelector("overleaf-zotero-popup")?.shadowRoot?.querySelector(".status")?.textContent?.includes("link my Zotero to this project"),
    );
    await popupInput(page).fill("knuth");
    await page.waitForFunction(() =>
      document.querySelector("overleaf-zotero-popup")?.shadowRoot?.querySelector(".status")?.textContent?.includes("bun run zotero:link"),
    );
    expect(await doc(page)).toBe("\\cite{}");
    await page.close();
  });
});
