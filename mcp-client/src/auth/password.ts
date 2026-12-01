import { BASE_URL, SESSION_FILE, USER_AGENT } from "../config.js";
import { SessionStore } from "./session.js";

/** Log in to a self-hosted Overleaf with email and password and save the session. */
export async function loginWithPassword(email: string, password: string, file: string = SESSION_FILE): Promise<void> {
  const store = new SessionStore(file);
  const headers = { "user-agent": USER_AGENT };

  const page = await fetch(`${BASE_URL}/login`, { headers, redirect: "manual" });
  store.applyResponse(page);
  const csrf = /name="ol-csrfToken" content="([^"]+)"/.exec(await page.text())?.[1];
  if (!csrf) throw new Error(`Could not read the CSRF token from ${BASE_URL}/login.`);

  const res = await fetch(`${BASE_URL}/login`, {
    method: "POST",
    headers: {
      ...headers,
      cookie: store.cookieHeader(),
      "content-type": "application/json",
      "x-csrf-token": csrf,
    },
    body: JSON.stringify({ _csrf: csrf, email, password }),
    redirect: "manual",
  });
  if (res.status !== 200 && !(res.status === 302 && res.headers.get("location") === "/project")) {
    throw new Error(`Overleaf rejected the email/password login (HTTP ${res.status}).`);
  }
  store.applyResponse(res);
  if (!store.hasSessionCookie()) throw new Error("Login succeeded but no session cookie was returned.");
  await store.persist(true);
}

async function main(): Promise<void> {
  const email = process.env.OVERLEAF_EMAIL;
  const password = process.env.OVERLEAF_PASSWORD;
  if (!email || !password) throw new Error("Set OVERLEAF_EMAIL and OVERLEAF_PASSWORD (e.g. in .env).");
  await loginWithPassword(email, password);
  process.stdout.write(`Logged in to ${BASE_URL} as ${email}. Session saved to ${SESSION_FILE}.\n`);
}

if (process.argv[1] && /password\.(ts|js)$/.test(process.argv[1])) {
  main().catch((err) => {
    process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(1);
  });
}
