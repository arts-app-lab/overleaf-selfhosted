// Optional outgoing email (SMTP) for Overleaf: `bun run email:setup`, `bun run email:test`.
// Writes Overleaf CE's OVERLEAF_EMAIL_* variables (server-ce/config/settings.js) to .env.
// docker-compose.yml passes them through without defaults, so when they are absent
// Overleaf sees nothing and email stays off (it checks `!= null`, so even an empty
// OVERLEAF_EMAIL_FROM_ADDRESS would turn it on).
import { $ } from "bun";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "..");
const ENV = join(ROOT, ".env");

export const EMAIL_VARS = [
  "OVERLEAF_EMAIL_FROM_ADDRESS",
  "OVERLEAF_EMAIL_REPLY_TO",
  "OVERLEAF_EMAIL_SMTP_HOST",
  "OVERLEAF_EMAIL_SMTP_PORT",
  "OVERLEAF_EMAIL_SMTP_SECURE",
  "OVERLEAF_EMAIL_SMTP_USER",
  "OVERLEAF_EMAIL_SMTP_PASS",
  "OVERLEAF_EMAIL_SMTP_TLS_REJECT_UNAUTH",
  "OVERLEAF_EMAIL_SMTP_IGNORE_TLS",
  "OVERLEAF_EMAIL_SMTP_NAME",
  "OVERLEAF_EMAIL_SMTP_LOGGER",
] as const;

function die(msg: string): never {
  console.error(msg);
  process.exit(1);
}

// Compose's .env parser: single quotes are literal (no $ interpolation, # allowed).
export function quoteEnv(v: string): string {
  if (/[\r\n']/.test(v)) die("Values can't contain a single quote or a newline.");
  return /^[A-Za-z0-9_.@:/+-]*$/.test(v) ? v : `'${v}'`;
}
export function unquoteEnv(v: string): string {
  const m = /^'(.*)'$/.exec(v) ?? /^"(.*)"$/.exec(v);
  return m ? m[1] : v;
}

function readEnv(): Record<string, string> {
  const out: Record<string, string> = {};
  if (!existsSync(ENV)) return out;
  for (const line of readFileSync(ENV, "utf8").split("\n")) {
    const m = /^([A-Z0-9_]+)=(.*)$/.exec(line.trim());
    if (m) out[m[1]] = unquoteEnv(m[2]);
  }
  return out;
}
function writeEnv(values: Record<string, string | undefined>) {
  let text = existsSync(ENV) ? readFileSync(ENV, "utf8") : "";
  for (const [k, v] of Object.entries(values)) {
    text = text.replace(new RegExp(`^${k}=.*\\n?`, "m"), "");
    if (v !== undefined) text = text.replace(/\n*$/, "\n") + `${k}=${quoteEnv(v)}\n`;
  }
  writeFileSync(ENV, text.replace(/^\n+/, ""), { mode: 0o600 });
}

export const emailConfigured = (env: Record<string, string> = readEnv()) => Boolean(env.OVERLEAF_EMAIL_FROM_ADDRESS);

function opt(args: string[], name: string): string | undefined {
  const i = args.indexOf(`--${name}`);
  if (i === -1) return undefined;
  const v = args[i + 1];
  if (v === undefined || v.startsWith("--")) die(`--${name} needs a value`);
  return v;
}

async function readPassword(args: string[]): Promise<string> {
  if (args.includes("--password-stdin")) {
    const text = await Bun.stdin.text();
    return text.replace(/\r?\n$/, "");
  }
  if (!process.stdin.isTTY) die("No terminal to prompt for the SMTP password. Pipe it in with --password-stdin.");
  process.stdout.write("SMTP password (not shown): ");
  return new Promise((resolve) => {
    let buf = "";
    process.stdin.setRawMode(true);
    process.stdin.resume();
    const onData = (chunk: Buffer) => {
      for (const ch of chunk.toString("utf8")) {
        if (ch === "\r" || ch === "\n") {
          process.stdin.setRawMode(false);
          process.stdin.pause();
          process.stdin.off("data", onData);
          process.stdout.write("\n");
          return resolve(buf);
        }
        if (ch === "\u0003") {
          process.stdin.setRawMode(false);
          process.stdout.write("\n");
          process.exit(130);
        }
        if (ch === "\u007f" || ch === "\b") buf = buf.slice(0, -1);
        else buf += ch;
      }
    };
    process.stdin.on("data", onData);
  });
}

const USAGE = `usage: bun run email:setup --host smtp.example.com --from "Overleaf <overleaf@example.com>"
         [--port 587] [--user name] [--password-stdin] [--secure] [--ignore-tls]
         [--no-verify-tls] [--name ehlo.hostname] [--reply-to addr] [--logger]
         [--require-confirmation | --no-require-confirmation] [--test you@example.com]
       bun run email:setup --off     (remove the email settings)`;

async function applyAndRestart() {
  // `up -d` recreates the container with the new environment; `restart` would keep the old one.
  if ((await $`docker compose ps -q sharelatex`.cwd(ROOT).quiet().nothrow().text()).trim() === "") {
    console.log("Overleaf isn't running; the settings apply on the next bun run up / bun run setup.");
    return false;
  }
  await $`docker compose up -d sharelatex`.cwd(ROOT);
  const env = readEnv();
  const url = `http://127.0.0.1:${env.OVERLEAF_PORT ?? "8600"}/status`;
  process.stdout.write("Waiting for Overleaf");
  for (let i = 0; i < 150; i++) {
    try {
      if ((await fetch(url)).ok) {
        console.log(" ready");
        return true;
      }
    } catch {}
    process.stdout.write(".");
    await Bun.sleep(2000);
  }
  die(" timed out. See: bun run logs sharelatex");
}

export async function emailSetup(args: string[]) {
  if (args.includes("--help") || args.includes("-h")) return console.log(USAGE);
  if (!existsSync(ENV)) die("No .env yet. Run: bun run setup");

  if (args.includes("--off")) {
    writeEnv(Object.fromEntries(EMAIL_VARS.map((k) => [k, undefined])));
    writeEnv({ EMAIL_CONFIRMATION_DISABLED: undefined });
    console.log("Email settings removed from .env.");
    await applyAndRestart();
    return;
  }

  const host = opt(args, "host");
  const from = opt(args, "from");
  if (!host || !from) die(USAGE);
  const port = opt(args, "port") ?? "587";
  if (!/^\d+$/.test(port)) die("--port must be a number");
  const user = opt(args, "user");
  const pass = user || args.includes("--password-stdin") ? await readPassword(args) : undefined;
  if (user && !pass) die("Empty SMTP password.");

  const values: Record<string, string | undefined> = {
    OVERLEAF_EMAIL_FROM_ADDRESS: from,
    OVERLEAF_EMAIL_REPLY_TO: opt(args, "reply-to"),
    OVERLEAF_EMAIL_SMTP_HOST: host,
    OVERLEAF_EMAIL_SMTP_PORT: port,
    // 465 is implicit TLS; 587/25 upgrade with STARTTLS when the server offers it.
    OVERLEAF_EMAIL_SMTP_SECURE: args.includes("--secure") || port === "465" ? "true" : "false",
    OVERLEAF_EMAIL_SMTP_USER: user,
    OVERLEAF_EMAIL_SMTP_PASS: pass,
    OVERLEAF_EMAIL_SMTP_TLS_REJECT_UNAUTH: args.includes("--no-verify-tls") ? "false" : undefined,
    OVERLEAF_EMAIL_SMTP_IGNORE_TLS: args.includes("--ignore-tls") ? "true" : undefined,
    OVERLEAF_EMAIL_SMTP_NAME: opt(args, "name"),
    OVERLEAF_EMAIL_SMTP_LOGGER: args.includes("--logger") ? "true" : undefined,
  };
  if (args.includes("--require-confirmation")) values.EMAIL_CONFIRMATION_DISABLED = "false";
  if (args.includes("--no-require-confirmation")) values.EMAIL_CONFIRMATION_DISABLED = undefined;
  writeEnv(values);
  console.log(`Email settings written to .env (SMTP ${host}:${port}${user ? `, user ${user}` : ", no auth"}).`);

  const running = await applyAndRestart();
  const to = opt(args, "test");
  if (running && to) await emailTest([to]);
  else if (running) console.log("Send a test message with: bun run email:test you@example.com");
}

// Sends through the running sharelatex container with Overleaf's own nodemailer and the
// same OVERLEAF_EMAIL_* environment Overleaf reads, so it tests exactly what Overleaf
// will use (including DNS inside the compose network).
const SEND_SCRIPT = `
const e = process.env;
const parse = (v) => (v == null ? undefined : JSON.parse(v));
const nodemailer = require(require.resolve("nodemailer", { paths: [process.cwd(), "/overleaf/services/web", "/overleaf"] }));
const params = { host: e.OVERLEAF_EMAIL_SMTP_HOST, port: e.OVERLEAF_EMAIL_SMTP_PORT, secure: parse(e.OVERLEAF_EMAIL_SMTP_SECURE),
  ignoreTLS: parse(e.OVERLEAF_EMAIL_SMTP_IGNORE_TLS), name: e.OVERLEAF_EMAIL_SMTP_NAME };
if (e.OVERLEAF_EMAIL_SMTP_USER != null || e.OVERLEAF_EMAIL_SMTP_PASS != null) params.auth = { user: e.OVERLEAF_EMAIL_SMTP_USER, pass: e.OVERLEAF_EMAIL_SMTP_PASS };
if (e.OVERLEAF_EMAIL_SMTP_TLS_REJECT_UNAUTH != null) params.tls = { rejectUnauthorized: parse(e.OVERLEAF_EMAIL_SMTP_TLS_REJECT_UNAUTH) };
const t = nodemailer.createTransport(params);
t.sendMail({ from: e.OVERLEAF_EMAIL_FROM_ADDRESS, replyTo: e.OVERLEAF_EMAIL_REPLY_TO || undefined, to: e.EMAIL_TEST_TO,
  subject: "Overleaf test email", text: "Overleaf can send email. Sent by bun run email:test from " + (e.OVERLEAF_SITE_URL || "your server") + "." })
  .then((info) => { console.log(info.response || "sent"); }, (err) => { console.error(err.message); process.exit(1); });
`;

export async function emailTest(args: string[]) {
  const to = args[0];
  if (!to?.includes("@")) die("usage: bun run email:test you@example.com");
  if (!emailConfigured()) die("Email isn't configured. Run: bun run email:setup --help");
  const r = await $`docker compose exec -T -w /overleaf/services/web -e EMAIL_TEST_TO=${to} sharelatex node -e ${SEND_SCRIPT}`
    .cwd(ROOT)
    .quiet()
    .nothrow();
  if (r.exitCode !== 0) {
    die(`Sending failed: ${(r.stderr.toString() || r.stdout.toString()).trim()}\nCheck the settings (bun run email:setup ...) and that the container is up (bun run status).`);
  }
  console.log(`Test email sent to ${to} (server said: ${r.stdout.toString().trim()}). Check the inbox and spam folder.`);
}
