# Instructions for AI agents (Claude Code, Codex, ...)

This repo is self-hosted Overleaf Community Edition plus an MCP server for it. Every operation is a `bun run <task>`. Do not use ssh, do not hand-edit `docker-compose.yml` values (they come from `.env`), and never print or commit `.env`, `MCP_TOKEN`, or `OVERLEAF_PASSWORD`.

## Set it up for the user

1. Check prerequisites: `docker compose version` (Compose v2) and `bun --version`. If Bun is missing: `curl -fsSL https://bun.sh/install | bash`. If Docker is missing, tell the user; don't install a daemon silently.
2. Ask one question if it isn't clear: **just for them on this machine, or hosted for a group?** Hosted needs a domain whose DNS points at this server and ports 80/443 open.
3. Run it:
   - Local: `bun run setup`
   - Hosted: `bun run setup --domain <domain>` (optionally `--email <admin email>`)
   - If the image pull fails, setup falls back to a ~25 minute local build; say so before waiting on it.
4. Verify: `bun run status`. Hosted: `curl -s -o /dev/null -w '%{http_code}' https://<domain>/login` is 200 and `https://<domain>/mcp` without a token is 401.
5. Connect the MCP (next section) and confirm with one real call, e.g. the `overleaf_status` tool.
6. Tell the user: the Overleaf URL, that the admin login is in `.env`, how to add people (`bun run user:add <email>` prints a set-password link; it also emails it once SMTP is set up), and the MCP connection details from `bun run mcp:config`.

## Add the MCP to Claude

`bun run mcp:config` prints the exact values for this install. The forms:

- **Claude Code, hosted:**
  `claude mcp add --transport http overleaf https://<domain>/mcp --header "Authorization: Bearer <MCP_TOKEN>"`
- **Claude (claude.ai, Desktop, mobile) as a custom connector, hosted:** Settings → Connectors → Add custom connector. Name `Overleaf`, URL `https://<domain>/mcp/<MCP_TOKEN>`. No OAuth fields. The token is in the URL, so give it only to people who should act as the Overleaf admin. The user has to do this click themselves in the Claude app; you can't add a claude.ai connector from the terminal.
- **Claude Code, local:** open Claude Code in this folder and approve `overleaf` from `.mcp.json`. For other folders, `bun run mcp:config` prints a `claude mcp add ... --scope user` line.
- **Claude Desktop, local:** `bun run mcp:config` prints a `claude_desktop_config.json` block (stdio via bun).

After `claude mcp add`, Claude Code needs a restart (or `/mcp`) to see the tools.

## Day to day

| Task | Command |
| --- | --- |
| Start / apply `.env` changes | `bun run up` |
| Stop | `bun run down` |
| Logs | `bun run logs [service]` |
| Add a user | `bun run user:add <email>` |
| Optional SMTP for invite / password emails | `bun run email:setup --host <h> --port <p> --user <u> --from "Name <addr>"`, then `bun run email:test <addr>`. The user types the password at the prompt, or pipe it with `--password-stdin`; never put it on the command line. README has provider presets. |
| New MCP token (everyone must reconnect) | `bun run mcp:token` |
| Backup / restore | `bun run backup` / `bun run restore backups/<stamp> --yes` |
| Missing LaTeX package (`File 'x.sty' not found`) | `bun run texlive <pkg>` now; add to `TEXLIVE_PACKAGES` in `.env` + `bun run up` to keep |
| Wipe everything | `bun run reset --yes`, **only when the user explicitly asks** |

## Working on the code

- `scripts/cli.ts`: every task. `scripts/e2e.ts`: hosted install check (`bun run test:e2e` after `bun run setup --domain localhost`). `scripts/email.ts`: SMTP setup/test; CI checks it against Mailpit with `scripts/e2e-email.ts`.
- `mcp-client/src`: the MCP server, run from source by bun (no build step). `index.ts` = stdio, `http.ts` = hosted (bearer header or `/mcp/<token>`). Restart the MCP client after edits; hosted: `bun run up` rebuilds the `mcp` container.
- `bun run test` runs unit tests and typecheck offline. CI (`.github/workflows/ci.yml`) also does a full hosted install and drives the MCP over HTTPS.
- Community Edition compiles are not sandboxed: anyone who can compile has root in the container. Don't open it to untrusted users.
