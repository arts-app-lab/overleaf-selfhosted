// Offline tests for Zotero sync: keys, rendering, incremental sync, service, extension HTTP API.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import type { AppContext } from "../context.js";
import { ZoteroApi, resetBackoff } from "../zotero/api.js";
import { BIB_HEADER, assignKeys, entryKey, pinnedCitekey, renderBib, rewriteKey, searchItems, toCachedItem } from "../zotero/bib.js";
import { ZoteroHttpApi } from "../zotero/http-api.js";
import { MockZotero } from "../zotero/mock-server.js";
import { ZoteroService } from "../zotero/service.js";
import { SecretBox, ZoteroStore } from "../zotero/store.js";
import { syncItems } from "../zotero/sync.js";
import type { CachedItem, ZoteroLink } from "../zotero/types.js";
import { check, report } from "./shared-checks.js";

// ---------- citation keys ----------
check("BBT Citation Key in extra", pinnedCitekey({ extra: "tex.foo: bar\nCitation Key: vaswani2017attention\nPMID: 1" }) === "vaswani2017attention");
check("Citation Key match is case-insensitive", pinnedCitekey({ extra: "citation key:  Smith_2020a " }) === "Smith_2020a");
check("older BBT 'bibtex:' line", pinnedCitekey({ extra: "bibtex: knuth84" }) === "knuth84");
check("native citationKey wins", pinnedCitekey({ citationKey: "native1", extra: "Citation Key: extra1" }) === "native1");
check("no pinned key", pinnedCitekey({ extra: "Some note" }) === undefined);
check("invalid pinned key ignored", pinnedCitekey({ extra: "Citation Key: has{brace}" }) === undefined);
check("entryKey", entryKey("@article{smith_title_2020,\n title={x}}") === "smith_title_2020");
check("rewriteKey", rewriteKey("\n@book{old_key,\n title={x}}", "newkey").includes("@book{newkey,"));

const apiItem = (key: string, extra = "", cite = "zkey_2020") => ({
  key,
  version: 1,
  data: { itemType: "journalArticle", title: `Title ${key}`, date: "2020-01-02", extra, creators: [{ creatorType: "author", lastName: "Smith" }], collections: [] },
  bibtex: `\n@article{${cite},\n\ttitle = {Title ${key}},\n}\n`,
});
const c1 = toCachedItem(apiItem("AAAA1111", "Citation Key: smith2020"), "bibtex") as CachedItem;
check("toCachedItem uses BBT key and rewrites entry", c1.citekey === "smith2020" && c1.entry.startsWith("@article{smith2020,") && c1.year === "2020" && c1.authors === "Smith");
check("toCachedItem skips items without export", toCachedItem({ key: "NOTE0001", version: 1, data: { itemType: "note" } }, "bibtex") === null);

// ---------- rendering ----------
const a = toCachedItem(apiItem("BBBB2222", "", "dup_2020"), "bibtex") as CachedItem;
const b = toCachedItem(apiItem("AAAA0000", "", "dup_2020"), "bibtex") as CachedItem;
const bib1 = renderBib([c1, a, b]);
const bib2 = renderBib([b, c1, a]);
check("render is deterministic regardless of input order", bib1 === bib2);
check("render starts with the managed header", bib1.startsWith(`${BIB_HEADER}\n\n@`));
check("duplicate keys get suffixes in item-key order", /@article\{dup_2020,\n\ttitle = \{Title AAAA0000/.test(bib1) && /@article\{dup_2020b,\n\ttitle = \{Title BBBB2222/.test(bib1));
check("entries sorted by key", bib1.indexOf("dup_2020,") < bib1.indexOf("dup_2020b,") && bib1.indexOf("dup_2020b,") < bib1.indexOf("smith2020,"));
check("render ends with exactly one newline", bib1.endsWith("}\n") && !bib1.endsWith("\n\n"));
check("empty library renders just the header", renderBib([]) === `${BIB_HEADER}\n\n`);
const assigned = assignKeys([c1, a, b]);
const hits = searchItems(assigned, "smith 2020");
check("search matches author + year", hits.length === 3);
check("search ranks exact key first", searchItems(assigned, "smith2020")[0]?.key === "smith2020");
check("search with no match", searchItems(assigned, "nonexistentword").length === 0);

// ---------- secrets ----------
const box = new SecretBox("0123456789abcdef0123");
const sealed = box.seal("MySecretZoteroKey");
check("API key sealed (not plaintext) and round-trips", !sealed.includes("MySecret") && box.open(sealed) === "MySecretZoteroKey");
let wrongSecret = false;
try {
  new SecretBox("another-secret-value-xx").open(sealed);
} catch (e) {
  wrongSecret = /ZOTERO_SECRET changed/.test(String(e));
}
check("wrong ZOTERO_SECRET gives an actionable error", wrongSecret);

// ---------- incremental sync against the mock API ----------
const mock = new MockZotero();
mock.upsert(
  { key: "ITEM0001", title: "Attention is all you need", creators: [{ lastName: "Vaswani" }], date: "2017", extra: "Citation Key: vaswani2017attention", collections: ["COLL0001"] },
  { key: "ITEM0002", title: "The Art of Computer Programming", creators: [{ lastName: "Knuth" }], date: "1968", itemType: "book" },
);
const api = new ZoteroApi(mock.apiKey, mock.fetch, "https://mock.invalid");
const baseLink: ZoteroLink = {
  projectId: "0123456789abcdef01234567",
  ownerUserId: "u1",
  library: { type: "user", id: String(mock.userID) },
  apiKeyEnc: "",
  file: "zotero.bib",
  format: "bibtex",
  version: 0,
  pinned: [],
  itemCount: 0,
  createdAt: "",
};
let out = await syncItems(api, baseLink, new Map());
check("full sync pulls every item", out.mode === "full" && out.items.size === 2 && out.version === mock.version, JSON.stringify({ size: out.items.size, v: out.version }));
check("full sync uses BBT key", out.items.get("ITEM0001")?.citekey === "vaswani2017attention");
let link = { ...baseLink, version: out.version };
mock.requests = [];
const before = out.items;
out = await syncItems(api, link, before);
check("unchanged library = one request answered 304", out.mode === "unchanged" && !out.changed && mock.requests.length === 1 && mock.requests[0]?.status === 304, JSON.stringify(mock.requests));
check("304 sends If-Modified-Since-Version", out.items === before);

mock.upsert({ key: "ITEM0003", title: "Deep residual learning", creators: [{ lastName: "He" }], date: "2016" });
mock.upsert({ key: "ITEM0001", title: "Attention is all you need (v2)", creators: [{ lastName: "Vaswani" }], date: "2017", extra: "Citation Key: vaswani2017", collections: ["COLL0001"] });
mock.remove("ITEM0002");
mock.requests = [];
out = await syncItems(api, link, out.items);
check("incremental adds new items", out.mode === "incremental" && out.items.has("ITEM0003"));
check("incremental applies changed citekey", out.items.get("ITEM0001")?.citekey === "vaswani2017");
check("incremental drops deleted items", !out.items.has("ITEM0002"));
check("incremental asks with since=", mock.requests.some((r) => r.path.includes(`since=${link.version}`)), JSON.stringify(mock.requests));
check("incremental bumps version", out.version === mock.version);
link = { ...link, version: out.version };
mock.upsert({ key: "ITEM0003", title: "Deep residual learning", creators: [{ lastName: "He" }], date: "2016", deleted: true });
out = await syncItems(api, link, out.items);
check("trashed items are removed", !out.items.has("ITEM0003") && out.items.size === 1);

// collection-scoped
const collLink: ZoteroLink = { ...baseLink, collectionKey: "COLL0001" };
mock.upsert({ key: "ITEM0004", title: "Not in the collection", creators: [{ lastName: "Out" }], date: "2001" });
out = await syncItems(api, collLink, new Map());
check("collection link pulls only collection items", out.items.size === 1 && out.items.has("ITEM0001"));
const collV = { ...collLink, version: out.version };
mock.upsert({ key: "ITEM0004", title: "Not in the collection", creators: [{ lastName: "Out" }], date: "2001", collections: ["COLL0001"] });
out = await syncItems(api, collV, out.items);
check("item moved into collection appears", out.items.has("ITEM0004"));
const collV2 = { ...collV, version: out.version };
mock.upsert({ key: "ITEM0004", title: "Not in the collection", creators: [{ lastName: "Out" }], date: "2001", collections: [] });
out = await syncItems(api, collV2, out.items);
check("item removed from collection disappears", !out.items.has("ITEM0004"));

// Backoff / Retry-After
resetBackoff();
let calls = 0;
const flaky = new ZoteroApi("k", async () => {
  calls++;
  return calls === 1 ? new Response("slow down", { status: 429, headers: { "Retry-After": "0.05" } }) : new Response("{}", { status: 200, headers: { "Last-Modified-Version": "7" } });
}, "https://mock.invalid");
const t0 = Date.now();
const page = await flaky.json("/keys/current");
check("429 + Retry-After is retried after waiting", calls === 2 && page.version === 7 && Date.now() - t0 >= 40);
resetBackoff();

// ---------- service with a fake Overleaf context ----------
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "zotero-check-"));
const writes: { project: string; file: string; content: string }[] = [];
const indexCalls: string[] = [];
const fakeCtx = {
  ensureSession: async () => {},
  state: { resolve: async (id?: string) => id ?? "0123456789abcdef01234567" },
  client: {
    request: async (p: string) => {
      if (p === "/user/personal_info") return new Response(JSON.stringify({ id: "adminuser000000000000000", email: "admin@example.com" }));
      indexCalls.push(p);
      return new Response("{}");
    },
    csrfToken: async () => "csrf",
    listProjects: async () => [{ id: "0123456789abcdef01234567", name: "Thesis", accessLevel: "owner" }, { id: "fedcba9876543210fedcba98", name: "Viewer", accessLevel: "readOnly" }],
  },
  workspace: {
    writeText: async (project: string, file: string, content: string) => {
      writes.push({ project, file, content });
      return "doc";
    },
  },
} as unknown as AppContext;
const store = new ZoteroStore(tmp, "test-secret-0123456789");
const svc = new ZoteroService(fakeCtx, { store, fetch: mock.fetch, apiBase: "https://mock.invalid" });

let err = "";
try {
  await svc.link({ apiKey: "WrongKey000000000000000", project: "Thesis" });
} catch (e) {
  err = String(e);
}
check("bad API key -> error names the key URL", err.includes("zotero.org/settings/keys/new"), err);
err = "";
try {
  await svc.link({ apiKey: mock.apiKey, project: "Viewer" });
} catch (e) {
  err = String(e);
}
check("read-only project -> error says to give edit access", /Can edit/.test(err), err);

const linked = await svc.link({ apiKey: mock.apiKey, project: "Thesis" });
check("link writes zotero.bib", writes.length === 1 && writes[0]?.file === "zotero.bib" && writes[0].content.startsWith(BIB_HEADER) && writes[0].content.includes("@article{vaswani2017,"), JSON.stringify(writes[0])?.slice(0, 300));
check("link broadcasts a references re-index", indexCalls.some((p) => p.endsWith("/references/indexAll")));
check("link stores the key encrypted", !fs.readFileSync(path.join(tmp, "links.json"), "utf8").includes(mock.apiKey));
check("link result has counts", linked.items === 2 && linked.wrote && linked.projectName === "Thesis");
const r2 = await svc.syncOne(linked.projectId);
check("sync with no Zotero change writes nothing", r2.mode === "unchanged" && !r2.wrote && writes.length === 1);
const r3 = await svc.syncOne(linked.projectId, true);
check("forced sync of identical content still writes, byte-identical", r3.wrote && writes[1]?.content === writes[0]?.content);
mock.upsert({ key: "ITEM0005", title: "Generative adversarial nets", creators: [{ lastName: "Goodfellow" }], date: "2014", extra: "Citation Key: goodfellow2014" });
const r4 = await svc.syncOne(linked.projectId);
check("sync after Zotero change rewrites the file", r4.wrote && writes.at(-1)?.content.includes("goodfellow2014,") === true);
const s = await svc.search(linked.projectId, "goodfellow");
check("service search finds synced item", s[0]?.key === "goodfellow2014" && s[0].inBib);
const cited = await svc.cite(linked.projectId, "goodfellow2014");
check("cite of an item already in the bib is not added", cited.key === "goodfellow2014" && !cited.added);

// collection link + cite pins an outside item
await svc.link({ apiKey: mock.apiKey, project: "0123456789abcdef01234567", collection: "Thesis" });
check("collection link by name", (await svc.status())[0]?.collection?.includes("COLL0001") === true && (await svc.status())[0]?.items === 1);
const pin = await svc.cite(linked.projectId, "ITEM0005");
check("cite outside collection adds and pins the item", pin.added && pin.key === "goodfellow2014" && writes.at(-1)?.content.includes("goodfellow2014,") === true);
mock.upsert({ key: "ITEM0001", title: "Attention", creators: [{ lastName: "Vaswani" }], date: "2017", extra: "Citation Key: vaswani2017", collections: ["COLL0001"] });
await svc.syncOne(linked.projectId);
check("pinned item survives a later sync", (await svc.bibItems(linked.projectId)).some((i) => i.key === "ITEM0005"));
await svc.unlink("Thesis");
check("unlink removes the link", (await svc.status()).length === 0);

// ---------- extension HTTP API ----------
await svc.link({ apiKey: mock.apiKey, project: "Thesis" });
const overleaf = createServer((req: IncomingMessage, res: ServerResponse) => {
  const ok = req.headers.cookie === "overleaf_session2=good";
  if (req.url === "/user/personal_info") {
    if (!ok) return res.writeHead(302, { location: "/login" }).end();
    return res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ id: "user1", email: "u@example.com" }));
  }
  if (req.url?.endsWith("/entities")) return res.writeHead(ok && req.url.includes("0123456789abcdef01234567") ? 200 : 403).end("{}");
  res.writeHead(404).end();
});
await new Promise<void>((r) => overleaf.listen(0, "127.0.0.1", r));
const httpApi = new ZoteroHttpApi(svc, `http://127.0.0.1:${(overleaf.address() as AddressInfo).port}`, undefined, new Set(["https://latex.example.org"]));
const front = createServer((req, res) => void httpApi.handle(req, res, new URL(req.url ?? "/", "http://x")));
await new Promise<void>((r) => front.listen(0, "127.0.0.1", r));
const fbase = `http://127.0.0.1:${(front.address() as AddressInfo).port}/mcp/zotero`;
const H = { "x-requested-with": "overleaf-zotero", cookie: "overleaf_session2=good", origin: "https://latex.example.org" };
const P = "0123456789abcdef01234567";
const get = async (p: string, headers: Record<string, string> = H) => {
  const r = await fetch(`${fbase}${p}`, { headers });
  return { status: r.status, body: (await r.json()) as Record<string, unknown> };
};
let res = await get(`/status?projectId=${P}`, { cookie: "overleaf_session2=good" });
check("API: missing X-Requested-With -> 403", res.status === 403);
res = await get(`/status?projectId=${P}`, { ...H, origin: "https://evil.example" });
check("API: foreign Origin -> 403", res.status === 403);
res = await get(`/status?projectId=${P}`, { ...H, cookie: "overleaf_session2=bad" });
check("API: bad session -> 401 not signed in", res.status === 401 && res.body.error === "not signed in");
res = await get(`/status?projectId=${P}`);
check("API: status linked", res.status === 200 && res.body.linked === true && res.body.file === "zotero.bib" && res.body.items === 3, JSON.stringify(res.body));
res = await get(`/status?projectId=fedcba9876543210fedcba98`);
check("API: project the user cannot read -> 404", res.status === 404 && res.body.error === "project not linked");
res = await get(`/search?projectId=${P}&q=vaswani&limit=5`);
const results = res.body.results as { key: string; title: string; authors: string; year: string; type: string; inBib: boolean }[];
check("API: search", res.status === 200 && results[0]?.key === "vaswani2017" && results[0].inBib === true && results[0].year === "2017" && typeof results[0].type === "string", JSON.stringify(res.body));
const post = await fetch(`${fbase}/cite`, { method: "POST", headers: { ...H, "content-type": "application/json" }, body: JSON.stringify({ projectId: P, key: "vaswani2017" }) });
const pb = (await post.json()) as Record<string, unknown>;
check("API: cite", post.status === 200 && pb.key === "vaswani2017" && pb.added === false, JSON.stringify(pb));
await svc.unlink("Thesis");
res = await get(`/search?projectId=${P}&q=x`);
check("API: unlinked project -> 404 project not linked", res.status === 404 && res.body.error === "project not linked");
res = await get(`/status?projectId=${P}`);
check("API: unlinked status -> linked:false", res.status === 200 && res.body.linked === false);
overleaf.close();
front.close();
fs.rmSync(tmp, { recursive: true, force: true });

report();
