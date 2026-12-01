import { AuthError, SessionStore } from "./auth/session.js";
import { loginWithPassword } from "./auth/password.js";
import { parseCookieInput, saveAndVerify } from "./auth/paste.js";
import { OverleafClient } from "./overleaf/client.js";
import { Artifacts } from "./overleaf/artifacts.js";
import { Workspace } from "./overleaf/workspace.js";
import { ProjectState } from "./state.js";
import path from "node:path";

const REAUTH_HELP =
  "Your Overleaf sign-in has ended (signed out, password changed, or expired), so this connection was signed out. " +
  "Sign in again: in Claude Code run /mcp, select overleaf and choose Authenticate; in Claude (claude.ai/Desktop) open " +
  "Settings -> Connectors -> Overleaf -> Connect. Then retry the tool.";

export interface ContextOptions {
  /**
   * Directory holding this context's session.json and state.json. Defaults to
   * OVERLEAF_HOME_DIR (the admin / single-user setup).
   */
  homeDir?: string;
  /**
   * Hosted OAuth users: the context is bound to a cookie jar the user created by
   * signing in, and must never fall back to the admin password or env cookie.
   */
  userBound?: boolean;
  /** Called when a user-bound session turns out to be signed out. */
  onSessionLost?: () => void | Promise<void>;
}

export class AppContext {
  readonly session: SessionStore;
  readonly client: OverleafClient;
  readonly workspace: Workspace;
  readonly artifacts: Artifacts;
  readonly state: ProjectState;

  private sessionLoaded = false;
  private envCookieChecked = false;
  private passwordLogins: number[] = [];

  private readonly userBound: boolean;

  constructor(private readonly options: ContextOptions = {}) {
    const dir = options.homeDir;
    this.userBound = options.userBound ?? false;
    this.session = new SessionStore(dir ? path.join(dir, "session.json") : undefined);
    this.client = new OverleafClient(this.session);
    this.workspace = new Workspace(this.client);
    this.artifacts = new Artifacts(this.client);
    this.state = new ProjectState(dir ? path.join(dir, "state.json") : undefined);
    this.client.onAuthFailure = this.userBound ? () => this.sessionLost() : () => this.loginAgain();
    if (this.userBound) this.client.authHelp = REAUTH_HELP;
  }

  /** A user-bound session can't be renewed without the password: tell the owner, then fail. */
  private async sessionLost(): Promise<boolean> {
    await this.options.onSessionLost?.();
    return false;
  }

  /** Email and password of the self-hosted admin account, when configured. */
  private credentials(): { email: string; password: string } | null {
    if (this.userBound) return null;
    const { OVERLEAF_EMAIL: email, OVERLEAF_PASSWORD: password } = process.env;
    return email && password ? { email, password } : null;
  }

  /**
   * Sign in again with the stored password. Returns false when no password is
   * configured or when three logins were already attempted in the last minute,
   * so a server that keeps rejecting the account cannot loop.
   */
  async loginAgain(): Promise<boolean> {
    const creds = this.credentials();
    if (!creds) return false;
    const now = Date.now();
    this.passwordLogins = this.passwordLogins.filter((t) => now - t < 60_000);
    if (this.passwordLogins.length >= 3) return false;
    this.passwordLogins.push(now);
    await loginWithPassword(creds.email, creds.password, this.session.filePath);
    await this.session.load();
    this.sessionLoaded = true;
    return true;
  }

  /** True when the session cookie is missing, expired, or expires within twelve hours. */
  private sessionNeedsRenewal(): boolean {
    if (!this.session.hasSessionCookie()) return true;
    const expiry = this.session.sessionExpiry();
    return expiry !== null && expiry.getTime() - Date.now() < 12 * 3_600_000;
  }

  async adoptEnvCookie(): Promise<void> {
    if (this.envCookieChecked || this.userBound) return;
    this.envCookieChecked = true;
    const raw = process.env.OVERLEAF_SESSION_COOKIE?.trim();
    if (!raw) return;
    const incoming = parseCookieInput(raw);
    await this.session.load();
    if (incoming.every((c) => this.session.cookieValue(c.name) === c.value)) return;
    try {
      await saveAndVerify(incoming, this.session.filePath);
    } catch (err) {
      if (this.session.hasSessionCookie()) return;
      throw new AuthError(
        `OVERLEAF_SESSION_COOKIE was rejected. ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  async ensureSession(): Promise<void> {
    if (this.sessionLoaded) {
      await this.session.reloadIfChanged();
      if (this.sessionNeedsRenewal() && this.credentials()) await this.loginAgain();
      return;
    }
    await this.adoptEnvCookie();
    let found = await this.session.load();
    if ((!found || this.sessionNeedsRenewal()) && this.credentials()) {
      await this.loginAgain();
      found = true;
    }
    if (!found || !this.session.hasSessionCookie()) {
      if (this.userBound) {
        await this.options.onSessionLost?.();
        throw new AuthError(`No Overleaf session for this connection. ${REAUTH_HELP}`);
      }
      throw new AuthError(
        `No Overleaf session at ${this.session.filePath}. ` +
          `For a self-hosted instance set OVERLEAF_EMAIL and OVERLEAF_PASSWORD in .env and the server signs in by itself. ` +
          `Otherwise call overleaf_set_session with a fresh session cookie, or run "npm run login:paste".`,
      );
    }
    this.sessionLoaded = true;
  }

  markSessionLoaded(): void {
    this.sessionLoaded = true;
  }

  async activeProject(projectId?: string): Promise<string> {
    await this.ensureSession();
    return await this.state.resolve(projectId);
  }
}
