// OAuth 2.1 authorization server + resource-server metadata for the hosted MCP, per
// the MCP authorization spec: RFC 9728 protected-resource metadata, RFC 8414 server
// metadata, RFC 7591 dynamic client registration, authorization code + PKCE (S256),
// refresh-token rotation, RFC 7009 revocation. People sign in with their own
// Overleaf email + password on a page served here; the password is checked by
// signing in to Overleaf and only the resulting cookie jar is kept.
//
// The SDK's mcpAuthRouter needs express and hard-codes /authorize, /token and
// /register at the site root, which Overleaf owns (/register, /login). So this is
// a small plain node:http implementation instead: discovery documents live at the
// root /.well-known/ paths (Caddy sends those to us) and every endpoint sits
// under /mcp/oauth/.
import type { IncomingMessage, ServerResponse } from "node:http";
import { createHash, timingSafeEqual } from "node:crypto";
import { OAuthClientMetadataSchema, type OAuthClientInformationFull } from "@modelcontextprotocol/sdk/shared/auth.js";
import { OAuthStore, newToken } from "./store.js";
import { errorPage, loginPage } from "./page.js";
import type { SignedIn } from "./overleaf.js";

export const OAUTH_PREFIX = "/mcp/oauth";
const SCOPE = "overleaf";
const CODE_TTL_MS = 5 * 60_000;
const PENDING_TTL_MS = 15 * 60_000;

export interface OAuthServerOptions {
  /** Public origin, e.g. https://overleaf.example.com. Also the issuer. */
  publicUrl: string;
  /** Path of the protected MCP endpoint (default /mcp). */
  resourcePath?: string;
  store: OAuthStore;
  /** Check credentials against Overleaf; throw when they are wrong. */
  signIn: (email: string, password: string) => Promise<SignedIn>;
  /** Whether a user's saved Overleaf session still works. */
  sessionAlive: (userKey: string) => Promise<boolean>;
}

export interface AccessGrant {
  userKey: string;
  email: string;
  clientId: string;
}

interface AuthRequest {
  clientId: string;
  redirectUri: string;
  codeChallenge: string;
  state?: string;
  scope?: string;
  resource?: string;
  createdAt: number;
}
interface CodeGrant extends AuthRequest {
  userKey: string;
}

class OAuthError extends Error {
  constructor(readonly code: string, message: string, readonly status = 400) {
    super(message);
  }
}

const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);
const BLOCKED_SCHEMES = new Set(["javascript:", "data:", "file:", "vbscript:", "blob:", "about:"]);

function acceptableRedirect(uri: string): boolean {
  let u: URL;
  try {
    u = new URL(uri);
  } catch {
    return false;
  }
  if (u.hash || BLOCKED_SCHEMES.has(u.protocol)) return false;
  if (u.protocol === "http:") return LOOPBACK.has(u.hostname);
  return true;
}

/** Exact match, except that a loopback redirect may use any port (RFC 8252 section 7.3). */
function redirectMatches(registered: string, given: string): boolean {
  if (registered === given) return true;
  try {
    const a = new URL(registered);
    const b = new URL(given);
    return a.protocol === "http:" && LOOPBACK.has(a.hostname) && a.hostname === b.hostname &&
      a.protocol === b.protocol && a.pathname === b.pathname && a.search === b.search;
  } catch {
    return false;
  }
}

function safeEqual(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

async function readBody(req: IncomingMessage): Promise<Record<string, string>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req) {
    size += (c as Buffer).length;
    if (size > 64 * 1024) throw new OAuthError("invalid_request", "request body too large");
    chunks.push(c as Buffer);
  }
  const raw = Buffer.concat(chunks).toString("utf8");
  if (!raw) return {};
  if ((req.headers["content-type"] ?? "").includes("application/json")) {
    try {
      return JSON.parse(raw) as Record<string, string>;
    } catch {
      throw new OAuthError("invalid_request", "body is not valid JSON");
    }
  }
  return Object.fromEntries(new URLSearchParams(raw));
}

function json(res: ServerResponse, status: number, body: unknown, extra: Record<string, string> = {}): void {
  res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store", ...extra }).end(JSON.stringify(body));
}
function html(res: ServerResponse, status: number, page: string): void {
  res.writeHead(status, {
    "content-type": "text/html; charset=utf-8",
    "cache-control": "no-store",
    "x-frame-options": "DENY",
    "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'",
    "referrer-policy": "no-referrer",
  }).end(page);
}

/** Failed sign-ins per client address: at most 10 in 10 minutes. */
class Limiter {
  private hits = new Map<string, number[]>();
  constructor(private readonly max: number, private readonly windowMs: number) {}
  blocked(key: string): boolean {
    const t = Date.now();
    const list = (this.hits.get(key) ?? []).filter((x) => t - x < this.windowMs);
    this.hits.set(key, list);
    return list.length >= this.max;
  }
  hit(key: string): void {
    this.hits.get(key)?.push(Date.now()) ?? this.hits.set(key, [Date.now()]);
  }
}

export class OAuthServer {
  readonly issuer: string;
  readonly resource: string;
  readonly resourceMetadataUrl: string;
  private readonly pending = new Map<string, AuthRequest>();
  private readonly codes = new Map<string, CodeGrant>();
  private readonly failedLogins = new Limiter(10, 10 * 60_000);
  private readonly registrations = new Limiter(30, 60 * 60_000);

  constructor(private readonly opts: OAuthServerOptions) {
    this.issuer = opts.publicUrl.replace(/\/+$/, "");
    const rp = opts.resourcePath ?? "/mcp";
    this.resource = `${this.issuer}${rp}`;
    this.resourceMetadataUrl = `${this.issuer}/.well-known/oauth-protected-resource${rp}`;
  }

  private get store(): OAuthStore {
    return this.opts.store;
  }

  /** Value for WWW-Authenticate on a 401 from the MCP endpoint. */
  challenge(invalidToken: boolean): string {
    const err = invalidToken ? `error="invalid_token", ` : "";
    return `Bearer ${err}resource_metadata="${this.resourceMetadataUrl}", scope="${SCOPE}"`;
  }

  /** The grant behind a bearer access token, or null. */
  verify(token: string): AccessGrant | null {
    const rec = this.store.find(token, "access");
    if (!rec) return null;
    const user = this.store.getUser(rec.userKey);
    return user ? { userKey: rec.userKey, email: user.email, clientId: rec.clientId } : null;
  }

  /** Sign a user out of every client (their Overleaf session ended). */
  async revokeUser(userKey: string): Promise<void> {
    await this.store.revokeUser(userKey);
  }

  protectedResourceMetadata() {
    return {
      resource: this.resource,
      authorization_servers: [this.issuer],
      scopes_supported: [SCOPE],
      bearer_methods_supported: ["header"],
      resource_name: "Overleaf",
    };
  }

  authorizationServerMetadata() {
    const p = `${this.issuer}${OAUTH_PREFIX}`;
    return {
      issuer: this.issuer,
      authorization_endpoint: `${p}/authorize`,
      token_endpoint: `${p}/token`,
      registration_endpoint: `${p}/register`,
      revocation_endpoint: `${p}/revoke`,
      response_types_supported: ["code"],
      grant_types_supported: ["authorization_code", "refresh_token"],
      code_challenge_methods_supported: ["S256"],
      token_endpoint_auth_methods_supported: ["none", "client_secret_post", "client_secret_basic"],
      revocation_endpoint_auth_methods_supported: ["none", "client_secret_post", "client_secret_basic"],
      scopes_supported: [SCOPE],
    };
  }

  /** Handle an OAuth or discovery request. Returns false when the path isn't ours. */
  async handle(req: IncomingMessage, res: ServerResponse, url: URL): Promise<boolean> {
    const p = url.pathname.replace(/\/+$/, "");
    const method = req.method ?? "GET";
    if (method === "OPTIONS" && (p.startsWith("/.well-known/") || p.startsWith(OAUTH_PREFIX))) {
      res.writeHead(204, cors).end();
      return true;
    }
    try {
      if (p === "/.well-known/oauth-protected-resource" || p === `/.well-known/oauth-protected-resource${new URL(this.resource).pathname}`) {
        json(res, 200, this.protectedResourceMetadata(), cors);
      } else if (p === "/.well-known/oauth-authorization-server" || p === "/.well-known/openid-configuration") {
        json(res, 200, this.authorizationServerMetadata(), cors);
      } else if (p === `${OAUTH_PREFIX}/register` && method === "POST") {
        await this.register(req, res);
      } else if (p === `${OAUTH_PREFIX}/authorize` && method === "GET") {
        this.authorizeGet(res, url);
      } else if (p === `${OAUTH_PREFIX}/authorize` && method === "POST") {
        await this.authorizePost(req, res);
      } else if (p === `${OAUTH_PREFIX}/token` && method === "POST") {
        await this.token(req, res);
      } else if (p === `${OAUTH_PREFIX}/revoke` && method === "POST") {
        await this.revoke(req, res);
      } else if (p.startsWith(OAUTH_PREFIX) || p.startsWith("/.well-known/oauth-")) {
        json(res, 404, { error: "not_found" });
      } else {
        return false;
      }
    } catch (err) {
      if (err instanceof OAuthError) json(res, err.status, { error: err.code, error_description: err.message }, cors);
      else throw err;
    }
    return true;
  }

  // ---------- registration (RFC 7591) ----------
  private async register(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const ip = clientIp(req);
    if (this.registrations.blocked(ip)) throw new OAuthError("too_many_requests", "too many registrations, try later", 429);
    const parsed = OAuthClientMetadataSchema.safeParse(await readBody(req));
    if (!parsed.success) throw new OAuthError("invalid_client_metadata", parsed.error.message);
    const meta = parsed.data;
    if (!meta.redirect_uris.length || !meta.redirect_uris.every(acceptableRedirect)) {
      throw new OAuthError("invalid_redirect_uri", "redirect_uris must be https, http on localhost, or an app scheme");
    }
    const method = meta.token_endpoint_auth_method ?? "client_secret_basic";
    if (!["none", "client_secret_post", "client_secret_basic"].includes(method)) {
      throw new OAuthError("invalid_client_metadata", `unsupported token_endpoint_auth_method ${method}`);
    }
    this.registrations.hit(ip);
    const client: OAuthClientInformationFull = {
      ...meta,
      client_name: meta.client_name?.slice(0, 100),
      token_endpoint_auth_method: method,
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      client_id: newToken(16),
      client_id_issued_at: Math.floor(Date.now() / 1000),
      ...(method === "none" ? {} : { client_secret: newToken(32), client_secret_expires_at: 0 }),
    };
    await this.store.addClient(client);
    json(res, 201, client, cors);
  }

  // ---------- authorize ----------
  private authorizeGet(res: ServerResponse, url: URL): void {
    const q = Object.fromEntries(url.searchParams);
    const client = q.client_id ? this.store.getClient(q.client_id) : undefined;
    if (!client) return html(res, 400, errorPage("Unknown client. Remove the connector in your app and add it again."));
    const redirectUri = q.redirect_uri ?? (client.redirect_uris.length === 1 ? client.redirect_uris[0] : undefined);
    if (!redirectUri || !client.redirect_uris.some((r) => redirectMatches(String(r), redirectUri))) {
      return html(res, 400, errorPage("The app sent a redirect address it did not register."));
    }
    const back = (error: string, description: string) => redirectTo(res, redirectUri, { error, error_description: description, state: q.state });
    if (q.response_type !== "code") return back("unsupported_response_type", "only response_type=code is supported");
    if (!q.code_challenge || q.code_challenge_method !== "S256") return back("invalid_request", "PKCE with code_challenge_method=S256 is required");
    if (q.resource && q.resource.replace(/\/$/, "") !== this.resource) return back("invalid_target", `resource must be ${this.resource}`);

    this.sweep();
    const request = newToken(18);
    this.pending.set(request, {
      clientId: client.client_id,
      redirectUri,
      codeChallenge: q.code_challenge,
      state: q.state,
      scope: q.scope,
      resource: q.resource,
      createdAt: Date.now(),
    });
    html(res, 200, loginPage({ request, clientName: client.client_name || "An MCP client", redirectHost: hostOf(redirectUri) }));
  }

  private async authorizePost(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const body = await readBody(req);
    const pending = body.request ? this.pending.get(body.request) : undefined;
    if (!pending || Date.now() - pending.createdAt > PENDING_TTL_MS) {
      return html(res, 400, errorPage("This sign-in page expired. Start connecting again from your app."));
    }
    const client = this.store.getClient(pending.clientId);
    const clientName = client?.client_name || "An MCP client";
    if (body.action === "deny") {
      this.pending.delete(body.request!);
      return redirectTo(res, pending.redirectUri, { error: "access_denied", error_description: "the user cancelled", state: pending.state });
    }
    const ip = clientIp(req);
    const again = (error: string, status = 200) =>
      html(res, status, loginPage({ request: body.request!, clientName, redirectHost: hostOf(pending.redirectUri), email: body.email, error }));
    if (this.failedLogins.blocked(ip)) return again("Too many failed sign-ins. Wait a few minutes and try again.", 429);
    if (!body.email || !body.password) return again("Enter your email and password.");

    let user: SignedIn;
    try {
      user = await this.opts.signIn(body.email, body.password);
    } catch {
      this.failedLogins.hit(ip);
      return again("Overleaf did not accept that email and password.");
    }
    await this.store.putUser(user.userKey, user.email);
    this.pending.delete(body.request!);
    const code = newToken(32);
    this.codes.set(code, { ...pending, userKey: user.userKey, createdAt: Date.now() });
    redirectTo(res, pending.redirectUri, { code, state: pending.state });
  }

  // ---------- token ----------
  private async token(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const body = await readBody(req);
    const client = this.authenticateClient(req, body);
    let issued: { access: string; refresh: string; expiresIn: number };
    let scope: string | undefined;

    if (body.grant_type === "authorization_code") {
      const grant = body.code ? this.codes.get(body.code) : undefined;
      if (body.code) this.codes.delete(body.code);
      if (!grant || Date.now() - grant.createdAt > CODE_TTL_MS || grant.clientId !== client.client_id) {
        throw new OAuthError("invalid_grant", "authorization code is invalid or expired");
      }
      if (body.redirect_uri && body.redirect_uri !== grant.redirectUri) throw new OAuthError("invalid_grant", "redirect_uri does not match");
      if (!body.code_verifier) throw new OAuthError("invalid_request", "code_verifier is required");
      const challenge = createHash("sha256").update(body.code_verifier).digest("base64url");
      if (!safeEqual(challenge, grant.codeChallenge)) throw new OAuthError("invalid_grant", "code_verifier does not match the code_challenge");
      scope = grant.scope ?? SCOPE;
      issued = await this.store.issue(grant.userKey, client.client_id, scope, grant.resource ?? this.resource);
    } else if (body.grant_type === "refresh_token") {
      const rec = body.refresh_token ? this.store.find(body.refresh_token, "refresh") : undefined;
      if (!rec || rec.clientId !== client.client_id) throw new OAuthError("invalid_grant", "refresh token is invalid or expired");
      await this.store.revoke(body.refresh_token!);
      // An unreachable Overleaf is not proof the session ended: keep the user signed in then.
      if (!(await this.opts.sessionAlive(rec.userKey).catch(() => true))) {
        await this.store.revokeUser(rec.userKey);
        throw new OAuthError("invalid_grant", "the Overleaf session ended; sign in again");
      }
      scope = rec.scope;
      issued = await this.store.issue(rec.userKey, client.client_id, rec.scope, rec.resource);
    } else {
      throw new OAuthError("unsupported_grant_type", "grant_type must be authorization_code or refresh_token");
    }
    json(res, 200, {
      access_token: issued.access,
      token_type: "Bearer",
      expires_in: issued.expiresIn,
      refresh_token: issued.refresh,
      scope,
    }, cors);
  }

  private async revoke(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const body = await readBody(req);
    const client = this.authenticateClient(req, body);
    if (body.token) {
      const rec = this.store.find(body.token, "access") ?? this.store.find(body.token, "refresh");
      if (rec && rec.clientId === client.client_id) await this.store.revoke(body.token);
    }
    json(res, 200, {}, cors);
  }

  private authenticateClient(req: IncomingMessage, body: Record<string, string>): OAuthClientInformationFull {
    let id = body.client_id;
    let secret = body.client_secret;
    const basic = /^Basic\s+(.+)$/i.exec(req.headers.authorization ?? "");
    if (basic) {
      const decoded = Buffer.from(basic[1]!, "base64").toString("utf8");
      const i = decoded.indexOf(":");
      id = decodeURIComponent(decoded.slice(0, i));
      secret = decodeURIComponent(decoded.slice(i + 1));
    }
    const client = id ? this.store.getClient(id) : undefined;
    if (!client) throw new OAuthError("invalid_client", "unknown client", 401);
    if (client.client_secret && !(secret && safeEqual(secret, client.client_secret))) {
      throw new OAuthError("invalid_client", "wrong or missing client_secret", 401);
    }
    return client;
  }

  private sweep(): void {
    const t = Date.now();
    for (const [k, v] of this.pending) if (t - v.createdAt > PENDING_TTL_MS) this.pending.delete(k);
    for (const [k, v] of this.codes) if (t - v.createdAt > CODE_TTL_MS) this.codes.delete(k);
  }
}

const cors = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET, POST, OPTIONS",
  "access-control-allow-headers": "authorization, content-type, mcp-protocol-version",
};

function clientIp(req: IncomingMessage): string {
  const fwd = req.headers["x-forwarded-for"];
  const first = (Array.isArray(fwd) ? fwd[0] : fwd)?.split(",")[0]?.trim();
  return first || req.socket.remoteAddress || "unknown";
}

function hostOf(uri: string): string {
  try {
    const u = new URL(uri);
    return u.host || u.protocol;
  } catch {
    return uri;
  }
}

function redirectTo(res: ServerResponse, uri: string, params: Record<string, string | undefined>): void {
  const u = new URL(uri);
  for (const [k, v] of Object.entries(params)) if (v !== undefined) u.searchParams.set(k, v);
  res.writeHead(302, { location: u.href, "cache-control": "no-store" }).end();
}
