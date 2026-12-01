// The two things the OAuth server needs from Overleaf: check an email + password by
// signing in (keeping the resulting cookie jar, not the password), and tell whether
// a kept cookie jar is still signed in.
import fsp from "node:fs/promises";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { BASE_URL, USER_AGENT } from "../config.js";
import { loginWithPassword } from "../auth/password.js";
import { SessionStore } from "../auth/session.js";
import { readMeta } from "../overleaf/html.js";

export interface SignedIn {
  /** Stable per Overleaf account: its user id, so the same person always maps to one key. */
  userKey: string;
  email: string;
}

async function probe(store: SessionStore): Promise<string | null> {
  const res = await fetch(`${BASE_URL}/project`, {
    headers: { cookie: store.cookieHeader(), "user-agent": USER_AGENT, accept: "text/html" },
    redirect: "manual",
  });
  if (res.status !== 200) return null;
  store.applyResponse(res);
  return readMeta(await res.text(), "ol-user_id") ?? "";
}

/**
 * Sign in to Overleaf as this user. On success the session is saved to
 * `<usersDir>/<userKey>/session.json`; on a wrong password nothing is written.
 */
export async function overleafSignIn(email: string, password: string, usersDir: string): Promise<SignedIn> {
  const normalized = email.trim().toLowerCase();
  const tmp = path.join(usersDir, `.signin-${randomUUID()}.json`);
  try {
    await loginWithPassword(normalized, password, tmp);
    const store = new SessionStore(tmp);
    await store.load();
    const userId = await probe(store);
    if (userId === null) throw new Error("Overleaf did not accept the session after signing in.");
    await store.persist(true);
    const userKey = /^[0-9a-f]{24}$/.test(userId)
      ? userId
      : createHash("sha256").update(normalized).digest("hex").slice(0, 24);
    const dir = path.join(usersDir, userKey);
    await fsp.mkdir(dir, { recursive: true, mode: 0o700 });
    await fsp.rename(tmp, path.join(dir, "session.json"));
    return { userKey, email: normalized };
  } finally {
    await fsp.rm(tmp, { force: true });
  }
}

/** True while the saved cookie jar in `dir` is still signed in to Overleaf. */
export async function overleafSessionAlive(dir: string): Promise<boolean> {
  const store = new SessionStore(path.join(dir, "session.json"));
  if (!(await store.load()) || !store.hasSessionCookie()) return false;
  const alive = (await probe(store)) !== null;
  if (alive) await store.persist();
  return alive;
}
