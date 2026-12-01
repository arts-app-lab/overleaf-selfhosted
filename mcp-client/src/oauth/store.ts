// Persistent state of the OAuth authorization server: registered clients, signed-in
// users, and issued tokens. One JSON file in the data volume (owner-only), so a
// restart of the mcp container doesn't sign anyone out. Tokens are stored as
// SHA-256 hashes, never in the clear. Overleaf cookie jars live next to it, one
// directory per user (users/<key>/session.json); passwords are never stored.
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { createHash, randomBytes } from "node:crypto";
import type { OAuthClientInformationFull } from "@modelcontextprotocol/sdk/shared/auth.js";

export const ACCESS_TTL_S = 3600;
export const REFRESH_TTL_S = 30 * 86_400;

export interface UserRecord {
  email: string;
  updatedAt: string;
}

export interface TokenRecord {
  kind: "access" | "refresh";
  userKey: string;
  clientId: string;
  scope?: string;
  resource?: string;
  /** Unix seconds. */
  expiresAt: number;
}

interface StoreData {
  version: 1;
  clients: Record<string, OAuthClientInformationFull>;
  users: Record<string, UserRecord>;
  tokens: Record<string, TokenRecord>;
}

export const newToken = (bytes = 32) => randomBytes(bytes).toString("base64url");
export const hashToken = (token: string) => createHash("sha256").update(token).digest("hex");
const now = () => Math.floor(Date.now() / 1000);

export class OAuthStore {
  private data: StoreData = { version: 1, clients: {}, users: {}, tokens: {} };
  private writing: Promise<void> = Promise.resolve();

  constructor(private readonly file: string) {
    try {
      const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as Partial<StoreData>;
      this.data = { version: 1, clients: parsed.clients ?? {}, users: parsed.users ?? {}, tokens: parsed.tokens ?? {} };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    }
  }

  /** Where this user's Overleaf cookie jar and project selection live. */
  userDir(userKey: string): string {
    return path.join(path.dirname(this.file), "users", userKey);
  }

  getClient(id: string): OAuthClientInformationFull | undefined {
    return this.data.clients[id];
  }

  async addClient(client: OAuthClientInformationFull): Promise<void> {
    this.data.clients[client.client_id] = client;
    await this.save();
  }

  getUser(key: string): UserRecord | undefined {
    return this.data.users[key];
  }

  async putUser(key: string, email: string): Promise<void> {
    this.data.users[key] = { email, updatedAt: new Date().toISOString() };
    await this.save();
  }

  /** Issue an access + refresh token pair for a user and client. */
  async issue(userKey: string, clientId: string, scope?: string, resource?: string) {
    const access = newToken();
    const refresh = newToken();
    const base = { userKey, clientId, scope, resource };
    this.data.tokens[hashToken(access)] = { ...base, kind: "access", expiresAt: now() + ACCESS_TTL_S };
    this.data.tokens[hashToken(refresh)] = { ...base, kind: "refresh", expiresAt: now() + REFRESH_TTL_S };
    await this.save();
    return { access, refresh, expiresIn: ACCESS_TTL_S };
  }

  /** A live token of the given kind, or undefined. */
  find(token: string, kind: TokenRecord["kind"]): TokenRecord | undefined {
    const rec = this.data.tokens[hashToken(token)];
    return rec && rec.kind === kind && rec.expiresAt > now() ? rec : undefined;
  }

  async revoke(token: string): Promise<void> {
    if (delete this.data.tokens[hashToken(token)]) await this.save();
  }

  /** Drop every token of a user (their Overleaf session ended): clients must sign in again. */
  async revokeUser(userKey: string): Promise<void> {
    for (const [h, rec] of Object.entries(this.data.tokens)) if (rec.userKey === userKey) delete this.data.tokens[h];
    await this.save();
  }

  private save(): Promise<void> {
    const t = now();
    for (const [h, rec] of Object.entries(this.data.tokens)) if (rec.expiresAt <= t) delete this.data.tokens[h];
    const text = JSON.stringify(this.data, null, 1);
    this.writing = this.writing.catch(() => {}).then(async () => {
      await fsp.mkdir(path.dirname(this.file), { recursive: true, mode: 0o700 });
      const tmp = `${this.file}.tmp`;
      await fsp.writeFile(tmp, text, { mode: 0o600 });
      await fsp.rename(tmp, this.file);
    });
    return this.writing;
  }
}
