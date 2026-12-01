// CI check for optional SMTP. Expects a running stack with Mailpit from
// docker/mailpit.ci.yml, then:
//   bun run email:setup --host mailpit --port 1025 --from "Overleaf <overleaf@example.com>"
//   bun scripts/e2e-email.ts
// Asserts, through Mailpit's HTTP API, that email:test and user:add's activation email arrive.
import { $ } from "bun";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "..");
const MAILPIT = process.env.MAILPIT_URL ?? "http://127.0.0.1:8025";

let failed = 0;
const check = (label: string, ok: boolean, detail = "") => {
  console.log(`${ok ? "PASS" : "FAIL"}  ${label}${ok ? "" : `  ${detail.slice(0, 400)}`}`);
  if (!ok) failed++;
};

type Summary = { ID: string; Subject: string; To: { Address: string }[] };
async function waitFor(to: string): Promise<{ Subject: string; Text: string } | undefined> {
  for (let i = 0; i < 30; i++) {
    const res = await fetch(`${MAILPIT}/api/v1/search?query=${encodeURIComponent(`to:"${to}"`)}`);
    const { messages } = (await res.json()) as { messages: Summary[] };
    const hit = messages.find((m) => m.To.some((t) => t.Address === to));
    if (hit) return (await (await fetch(`${MAILPIT}/api/v1/message/${hit.ID}`)).json()) as { Subject: string; Text: string };
    await Bun.sleep(1000);
  }
}

const stamp = Date.now();
const testTo = `smtp-test-${stamp}@example.com`;
const t = await $`bun run email:test ${testTo}`.cwd(ROOT).nothrow();
check("email:test exits 0", t.exitCode === 0, t.stderr.toString() + t.stdout.toString());
const testMsg = await waitFor(testTo);
check("email:test message reached Mailpit", testMsg?.Subject === "Overleaf test email", JSON.stringify(testMsg));

const userTo = `smtp-user-${stamp}@example.com`;
const add = await $`bun run user:add ${userTo}`.cwd(ROOT).nothrow().text();
check("user:add says an email was sent", /emailed/.test(add), add);
const link = /(\S*\/user\/activate\?token=\S+)/.exec(add)?.[1];
check("user:add still prints the activation link", Boolean(link), add);
const activation = await waitFor(userTo);
const token = link && new URL(link).searchParams.get("token");
check("activation email reached Mailpit with the same link", Boolean(token && activation?.Text.includes(token)), JSON.stringify(activation)?.slice(0, 400));

console.log(failed ? `\n${failed} failed` : "\nall passed");
process.exit(failed ? 1 : 0);
