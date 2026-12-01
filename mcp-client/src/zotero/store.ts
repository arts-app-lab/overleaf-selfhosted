// Links and item caches on disk (the mcp container's /data volume when hosted).
// API keys are AES-256-GCM encrypted with a key derived from ZOTERO_SECRET.
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { createCipheriv, createDecipheriv, randomBytes, scryptSync } from "node:crypto";
import { HOME_DIR } from "../config.js";
import type { CachedItem, ZoteroLink } from "./types.js";

export class SecretBox {
  private readonly key: Buffer;
  constructor(secret: string) {
    if (secret.length < 16) throw new Error("ZOTERO_SECRET must be at least 16 characters.");
    this.key = scryptSync(secret, "overleaf-zotero-sync/v1", 32);
  }
  seal(plain: string): string {
    const iv = randomBytes(12);
    const c = createCipheriv("aes-256-gcm", this.key, iv);
    const body = Buffer.concat([c.update(plain, "utf8"), c.final()]);
    return `v1:${Buffer.concat([iv, c.getAuthTag(), body]).toString("base64")}`;
  }
  open(sealed: string): string {
    const raw = Buffer.from(sealed.replace(/^v1:/, ""), "base64");
    const d = createDecipheriv("aes-256-gcm", this.key, raw.subarray(0, 12));
    d.setAuthTag(raw.subarray(12, 28));
    try {
      return Buffer.concat([d.update(raw.subarray(28)), d.final()]).toString("utf8");
    } catch {
      throw new Error("Could not decrypt a stored Zotero API key: ZOTERO_SECRET changed. Link the project again (bun run zotero:link).");
    }
  }
}

async function writeAtomic(file: string, text: string): Promise<void> {
  await fsp.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  await fsp.writeFile(tmp, text, { mode: 0o600 });
  await fsp.rename(tmp, file);
}

export class ZoteroStore {
  readonly box: SecretBox;
  constructor(
    readonly dir: string = path.join(HOME_DIR, "zotero"),
    secret: string | undefined = process.env.ZOTERO_SECRET,
  ) {
    this.box = new SecretBox(secret || ZoteroStore.localSecret(dir));
  }

  /** Without ZOTERO_SECRET (local stdio use) keep a random secret next to the data, readable only by this user. */
  private static localSecret(dir: string): string {
    const file = path.join(dir, ".secret");
    try {
      return fs.readFileSync(file, "utf8").trim();
    } catch {
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      const s = randomBytes(32).toString("base64url");
      fs.writeFileSync(file, s, { mode: 0o600 });
      return s;
    }
  }

  private get linksFile(): string {
    return path.join(this.dir, "links.json");
  }

  async links(): Promise<ZoteroLink[]> {
    try {
      return (JSON.parse(await fsp.readFile(this.linksFile, "utf8")) as { links: ZoteroLink[] }).links ?? [];
    } catch {
      return [];
    }
  }

  async saveLinks(links: ZoteroLink[]): Promise<void> {
    const sorted = [...links].sort((a, b) => (a.projectId < b.projectId ? -1 : 1));
    await writeAtomic(this.linksFile, JSON.stringify({ links: sorted }, null, 2));
  }

  /** Read-modify-write one link (re-reads the file so concurrent processes don't drop each other's links). */
  async update(projectId: string, fn: (l: ZoteroLink) => ZoteroLink | null): Promise<ZoteroLink | null> {
    const links = await this.links();
    const i = links.findIndex((l) => l.projectId === projectId);
    if (i === -1) return null;
    const next = fn(links[i] as ZoteroLink);
    if (next) links[i] = next;
    else links.splice(i, 1);
    await this.saveLinks(links);
    return next;
  }

  async put(link: ZoteroLink): Promise<void> {
    const links = (await this.links()).filter((l) => l.projectId !== link.projectId);
    links.push(link);
    await this.saveLinks(links);
  }

  private itemsFile(projectId: string): string {
    return path.join(this.dir, `items-${projectId.replace(/[^A-Za-z0-9_-]/g, "")}.json`);
  }

  async items(projectId: string): Promise<Map<string, CachedItem>> {
    try {
      const list = JSON.parse(await fsp.readFile(this.itemsFile(projectId), "utf8")) as CachedItem[];
      return new Map(list.map((i) => [i.key, i]));
    } catch {
      return new Map();
    }
  }

  async saveItems(projectId: string, items: Map<string, CachedItem>): Promise<void> {
    const list = [...items.values()].sort((a, b) => (a.key < b.key ? -1 : 1));
    await writeAtomic(this.itemsFile(projectId), JSON.stringify(list));
  }

  async dropItems(projectId: string): Promise<void> {
    await fsp.rm(this.itemsFile(projectId), { force: true });
  }
}
