// The packed Chrome extension against a real hosted install (Overleaf 6.x
// editor, Caddy, the mcp container's /mcp/zotero API) with a mock Zotero.
// Needs a running stack set up like CI's e2e job:
//   .env: ZOTERO_API_BASE=http://host.docker.internal:8791  ZOTERO_STREAM_URL=off
//   bun run setup --domain localhost
// Run: bun run extension:test --real   (OVERLEAF_TEST_BASE overrides https://<OVERLEAF_DOMAIN>[:<OVERLEAF_HTTPS_PORT>])
import { afterAll, beforeAll, expect, test } from "bun:test";
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium, type BrowserContext, type Page } from "playwright";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { MockZotero } from "../../../mcp-client/src/zotero/mock-server.ts";
import { build } from "../../scripts/build";

const REPO = join(import.meta.dir, "../../..");
const envFile = join(REPO, ".env");
if (!existsSync(envFile)) throw new Error("No .env: set up a hosted stack first (bun run setup --domain localhost, with ZOTERO_API_BASE in .env)");
const env = Object.fromEntries(
  readFileSync(envFile, "utf8").split("\n").filter((l) => l.includes("=")).map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]),
) as Record<string, string>;
const httpsPort = env.OVERLEAF_HTTPS_PORT && env.OVERLEAF_HTTPS_PORT !== "443" ? `:${env.OVERLEAF_HTTPS_PORT}` : "";
const base = process.env.OVERLEAF_TEST_BASE ?? `https://${env.OVERLEAF_DOMAIN ?? "localhost"}${httpsPort}`;
if (!env.ZOTERO_API_BASE?.includes("host.docker.internal")) throw new Error("Set ZOTERO_API_BASE=http://host.docker.internal:8791 in .env and rerun bun run up");

const insecure: typeof fetch = ((url: string | URL | Request, init?: RequestInit) =>
  fetch(url, { ...init, tls: { rejectUnauthorized: false } } as RequestInit)) as typeof fetch;

let mcp: Client;
let mock: MockZotero;
let ctx: BrowserContext;
let tmp: string;
let projectId = "";

const call = async (name: string, args: Record<string, unknown> = {}) => {
  const r = (await mcp.callTool({ name, arguments: args })) as { isError?: boolean; content: { text?: string }[] };
  const text = r.content.map((c) => c.text ?? "").join("\n");
  if (r.isError) throw new Error(`${name}: ${text}`);
  return text;
};

beforeAll(async () => {
  mock = new MockZotero("ExtE2eMockZoteroKey00000");
  mock.upsert(
    { key: "ITEM0001", title: "Attention is all you need", creators: [{ lastName: "Vaswani" }], date: "2017", extra: "Citation Key: vaswani2017attention" },
    { key: "ITEM0002", title: "The Art of Computer Programming", creators: [{ lastName: "Knuth" }], date: "1968", itemType: "book" },
  );
  await mock.listen(Number(new URL(env.ZOTERO_API_BASE!).port || 80), "0.0.0.0");

  mcp = new Client({ name: "extension-e2e", version: "0" });
  await mcp.connect(
    new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { fetch: insecure, requestInit: { headers: { Authorization: `Bearer ${env.MCP_TOKEN}` } } }),
  );
  const created = await call("overleaf_create_project", { name: `ext-e2e-${Date.now()}` });
  projectId = /[0-9a-f]{24}/.exec(created)?.[0] ?? "";
  if (!projectId) throw new Error(`no project id in: ${created}`);
  await call("overleaf_write_file", {
    projectId,
    filePath: "main.tex",
    content: "\\documentclass{article}\n\\begin{document}\nZOTEROHERE\n\\bibliography{zotero}\n\\end{document}\n",
  });
  await call("zotero_link", { apiKey: mock.apiKey, projectId });

  const { dirs } = await build();
  tmp = mkdtempSync(join(tmpdir(), "ozx-real-"));
  const ext = join(tmp, "ext");
  cpSync(dirs.chrome!, ext, { recursive: true });
  const m = JSON.parse(readFileSync(join(ext, "manifest.json"), "utf8"));
  m.host_permissions = [`${new URL(base).protocol}//${new URL(base).hostname}/*`];
  writeFileSync(join(ext, "manifest.json"), JSON.stringify(m));
  ctx = await chromium.launchPersistentContext(join(tmp, "profile"), {
    channel: "chromium",
    headless: true,
    ignoreHTTPSErrors: true, // Caddy's local CA for localhost
    viewport: { width: 1400, height: 900 },
    args: [`--disable-extensions-except=${ext}`, `--load-extension=${ext}`],
  });
}, 120000);

afterAll(async () => {
  await ctx?.close();
  if (projectId) {
    await call("zotero_unlink", { projectId }).catch(() => {});
    await call("overleaf_delete_project", { projectId, confirm: true, permanent: true }).catch(() => {});
  }
  await mcp?.close().catch(() => {});
  mock?.close();
  if (tmp) rmSync(tmp, { recursive: true, force: true });
});

const docText = (p: Page) =>
  p.evaluate(() => (window as any).__overleafZoteroPage?.findView()?.state.doc.toString() as string | undefined);

test("real Overleaf: Ctrl+Space in \\cite{} searches Zotero and inserts the key", async () => {
  const sw = ctx.serviceWorkers()[0] ?? (await ctx.waitForEvent("serviceworker"));
  await sw.evaluate(async (o) => chrome.storage.sync.set({ origins: [o], altHotkey: "Alt+Z" }), new URL(base).origin);
  for (let i = 0; i < 50; i++) {
    if ((await sw.evaluate(() => chrome.scripting.getRegisteredContentScripts().then((s) => s.length))) === 2) break;
    await Bun.sleep(100);
  }

  const zoteroResponses: { url: string; status: number }[] = [];
  ctx.on("response", (r) => {
    if (r.url().includes("/mcp/zotero/")) zoteroResponses.push({ url: r.url(), status: r.status() });
  });

  const page = await ctx.newPage();
  page.on("pageerror", (e) => console.error("pageerror:", e.message));
  await page.goto(`${base}/login`);
  await page.fill('input[name="email"]', env.OVERLEAF_EMAIL!);
  await page.fill('input[name="password"]', env.OVERLEAF_PASSWORD!);
  await Promise.all([page.waitForURL(/\/project/, { timeout: 30000 }), page.click('button[type="submit"]')]);

  await page.goto(`${base}/project/${projectId}`);
  await page.waitForSelector(".cm-content", { timeout: 60000 });
  await page.waitForFunction(() => document.documentElement.hasAttribute("data-overleaf-zotero-page"));
  await page.waitForFunction(() => (window as any).__overleafZoteroPage.findView()?.state.doc.toString().includes("ZOTEROHERE"), null, { timeout: 30000 });
  const hookViews = await page.evaluate(() => (window as any).__overleafZoteroPage.views.size as number);
  console.log(`INFO  EditorView found via Overleaf's extension hook: ${hookViews > 0}`);
  expect(hookViews).toBeGreaterThan(0);

  // Select the placeholder and replace it by typing, like a user.
  await page.evaluate(() => {
    const v = (window as any).__overleafZoteroPage.findView();
    const from = v.state.doc.toString().indexOf("ZOTEROHERE");
    v.dispatch({ selection: { anchor: from, head: from + "ZOTEROHERE".length } });
    v.focus();
  });
  await page.keyboard.type("See \\cite{");
  // Overleaf auto-closes the brace; make sure there is exactly one.
  if (!(await docText(page))?.includes("See \\cite{}")) await page.keyboard.type("}"), await page.keyboard.press("ArrowLeft");
  await page.keyboard.press("Escape"); // dismiss Overleaf's own autocomplete, if open

  const input = page.locator("overleaf-zotero-popup input");
  for (let i = 0; i < 20 && !(await input.count()); i++) {
    await page.keyboard.press("Control+Space");
    await page.waitForTimeout(200);
  }
  await input.fill("attention");
  await page.locator('overleaf-zotero-popup li[data-key="vaswani2017attention"]').waitFor({ timeout: 15000 });
  await page.keyboard.press("Enter");
  await page.waitForFunction(() => (window as any).__overleafZoteroPage.findView().state.doc.toString().includes("\\cite{vaswani2017attention}"));

  // Second key after a comma.
  await page.keyboard.type(",");
  await page.keyboard.press("Escape");
  await page.keyboard.press("Control+Space");
  await input.fill("knuth");
  const knuth = page.locator("overleaf-zotero-popup li").first();
  await knuth.waitFor({ timeout: 15000 });
  const knuthKey = await knuth.getAttribute("data-key");
  await page.keyboard.press("Enter");
  await page.waitForFunction(
    (k) => (window as any).__overleafZoteroPage.findView().state.doc.toString().includes(`\\cite{vaswani2017attention,${k}}`),
    knuthKey,
  );
  for (let i = 0; i < 50 && zoteroResponses.filter((r) => r.url.includes("/cite")).length < 2; i++) await Bun.sleep(100);
  console.log(`INFO  /mcp/zotero responses seen: ${JSON.stringify(zoteroResponses)}`);
  expect(zoteroResponses.some((r) => r.url.includes("/search") && r.status === 200)).toBe(true);
  expect(zoteroResponses.filter((r) => r.url.includes("/cite")).every((r) => r.status === 200)).toBe(true);
  expect(await page.locator("overleaf-zotero-toast").count()).toBe(0);

  // The edit went through Overleaf's realtime: the server copy has it.
  let saved = "";
  for (let i = 0; i < 30 && !saved.includes("vaswani2017attention,"); i++) {
    await Bun.sleep(500);
    saved = await call("overleaf_read_file", { projectId, filePath: "main.tex" });
  }
  expect(saved).toContain(`See \\cite{vaswani2017attention,${knuthKey}}`);
}, 180000);
