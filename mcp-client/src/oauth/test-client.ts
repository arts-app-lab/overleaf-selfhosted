// Test helper: connect an MCP client to the hosted server the way Claude Code does
// (SDK OAuth: discovery, dynamic registration, authorization code + PKCE), with the
// browser step replaced by POSTing the sign-in form. Used by oauth-check and e2e.
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { UnauthorizedError, type OAuthClientProvider } from "@modelcontextprotocol/sdk/client/auth.js";
import type { OAuthClientInformationMixed, OAuthTokens } from "@modelcontextprotocol/sdk/shared/auth.js";

type Fetch = typeof fetch;

export class FormLoginProvider implements OAuthClientProvider {
  info?: OAuthClientInformationMixed;
  saved?: OAuthTokens;
  verifier = "";
  code?: string;
  /** Last sign-in page HTML, for asserting on errors. */
  lastPage = "";

  constructor(
    private readonly email: string,
    private readonly password: string,
    private readonly fetchFn: Fetch = fetch,
  ) {}

  get redirectUrl() {
    return "http://127.0.0.1:33418/callback";
  }
  get clientMetadata() {
    return { client_name: "oauth test", redirect_uris: [this.redirectUrl], token_endpoint_auth_method: "none" };
  }
  clientInformation() {
    return this.info;
  }
  saveClientInformation(info: OAuthClientInformationMixed) {
    this.info = info;
  }
  tokens() {
    return this.saved;
  }
  saveTokens(tokens: OAuthTokens) {
    this.saved = tokens;
  }
  saveCodeVerifier(v: string) {
    this.verifier = v;
  }
  codeVerifier() {
    return this.verifier;
  }
  async redirectToAuthorization(url: URL) {
    const page = await (await this.fetchFn(url)).text();
    const request = /name="request" value="([^"]+)"/.exec(page)?.[1];
    if (!request) throw new Error(`no sign-in form at ${url}: ${page.slice(0, 200)}`);
    const res = await this.fetchFn(new URL("authorize", url), {
      method: "POST",
      redirect: "manual",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ request, email: this.email, password: this.password, action: "allow" }),
    });
    const location = res.headers.get("location");
    if (!location) {
      this.lastPage = await res.text();
      return;
    }
    const back = new URL(location);
    if (back.searchParams.get("state") !== url.searchParams.get("state")) throw new Error("state mismatch");
    this.code = back.searchParams.get("code") ?? undefined;
  }
}

/** Connect as `email`; resolves to a connected client, or throws with the sign-in page on failure. */
export async function connectWithOAuth(mcpUrl: string, provider: FormLoginProvider, fetchFn: Fetch = fetch): Promise<Client> {
  const make = () => new StreamableHTTPClientTransport(new URL(mcpUrl), { authProvider: provider, fetch: fetchFn });
  const first = new Client({ name: "oauth-test", version: "0" });
  const transport = make();
  try {
    await first.connect(transport);
    return first;
  } catch (err) {
    if (!(err instanceof UnauthorizedError)) throw err;
  }
  if (!provider.code) throw new Error(`sign-in failed: ${provider.lastPage.replace(/<style>[\s\S]*?<\/style>/, "").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").slice(0, 300)}`);
  await transport.finishAuth(provider.code);
  const client = new Client({ name: "oauth-test", version: "0" });
  await client.connect(make());
  return client;
}
