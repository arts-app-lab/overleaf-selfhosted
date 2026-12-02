---
name: overleaf-selfhosted
description: Set up, operate and troubleshoot this self-hosted Overleaf + MCP server repo. Use when asked to install or host Overleaf, connect the Overleaf MCP to Claude Code or claude.ai, add users, back up or restore, upgrade Overleaf, link Zotero, fix a missing LaTeX package, or when anything here "doesn't work". Every operation is `bun run <task>`; start with `bun run doctor`.
---

# Self-hosted Overleaf + MCP: recipes

Rules: every operation is `bun run <task>` from the repo root, non-interactive. No ssh. Never print, paste or commit `.env`, `MCP_TOKEN` or `OVERLEAF_PASSWORD`; don't `cat .env`. Use `--json` when you need to read the result (`bun run --silent <task> --json` keeps bun's own banner off stdout). Full reference: `AGENTS.md`.

## 0. Doctor first (always)

```sh
bun run --silent doctor --json
```

One JSON object: `ok`, `failed`, and `checks[]` of `{name, ok, detail, fix}`. If `ok` is false, run the `fix` of the first failing check that is not `skipped`, then rerun doctor. Repeat until `ok: true`. Before setup it still reports Docker and port conflicts, so use it to pick setup flags.

## 1. Set up locally (just this machine)

```sh
bun run doctor                 # Docker running? 8600 free?
bun run setup                  # --port 8601 if 8600 is taken; --texlive full for broad package coverage
bun run --silent doctor --json # expect ok: true
```

Overleaf is at http://127.0.0.1:8600; the admin login is in `.env` (tell the user where, not what). Image pull failing means a local build: minutes for lean, about 10 for full; say so before waiting.

## 2. Set up hosted (a group, with a domain)

Needs DNS for the domain pointing at this machine and ports 80/443 reachable.

```sh
bun run setup --domain overleaf.example.com --email admin@example.com
bun run --silent doctor --json   # tls check: /login 200, trusted cert, /mcp 401, OAuth metadata
```

443/80 taken (doctor `ports` fails; on macOS often Tailscale): add `--https-port 8443 --http-port 8080`. URLs become `https://<domain>:8443`. Let's Encrypt needs the real 80/443, so this suits `--domain localhost`, internal names (Caddy's local CA, doctor accepts it) or a port forward from 443.

## 3. Add the MCP to Claude Code

Get the exact lines for this install: `bun run --silent mcp:config --json`.

- **Local, stdio, in this folder:** start Claude Code in the repo and approve `overleaf` from `.mcp.json`.
- **Local, stdio, any folder:** use the `claudeCode` value from `mcp:config --json`. It looks like:
  `claude mcp add overleaf --scope user -e OVERLEAF_HOME_DIR=<repo>/.session -e OVERLEAF_BASE_URL=http://127.0.0.1:8600 -- bun <repo>/mcp-client/src/index.ts`
- **Hosted, HTTP + OAuth (people):** `claude mcp add --transport http overleaf https://<domain>/mcp`, then the user runs `/mcp`, picks `overleaf`, Authenticate, and signs in with their Overleaf email and password in the browser.
- **Hosted, HTTP + admin token (automation only):** the `admin.claudeCode` value from `mcp:config --json` (`--header "Authorization: Bearer <MCP_TOKEN>"`). It acts as the Overleaf admin; don't hand it to people or echo it into chat.

Then restart Claude Code (or `/mcp`) and confirm with one real call: the `overleaf_status` tool.

## 4. Add as a claude.ai connector (claude.ai, Desktop, mobile)

Hosted only (needs a public HTTPS URL). The user does this in the Claude app; you can't do it from the terminal or type their password:

Settings → Connectors → Add custom connector → Name `Overleaf`, URL `https://<domain>/mcp` (no OAuth fields) → Connect → sign in with their Overleaf account. They need an account first (recipe 5).

## 5. Users

```sh
bun run user:add someone@example.com   # prints a set-password link to send them
```

With SMTP configured (`bun run email:setup ...`, see AGENTS.md) Overleaf also emails it. Each person then connects with OAuth (recipes 3 and 4) and sees only their projects.

## 6. Backups

```sh
bun run backup:schedule --every 6h --keep 14 --json   # add --remote <rclone remote>:<path> for offsite
bun run backup:now --json                             # {"ok":true,"stamp":...}
bun run backup:list --json
bun run restore <stamp|latest> --yes --json           # replaces ALL data: only when the user asks
bun run restore --from-toolkit <tarball> --yes --json # import an Overleaf Toolkit install (AGENTS.md "Migrate from Overleaf Toolkit")
```

Doctor's `backups` check warns when the schedule is off and fails when the newest backup is older than twice the interval.

## 7. Upgrade Overleaf

```sh
bun run --silent upgrade --dry-run --json   # show the user current -> target and releaseNotes
bun run --silent upgrade --json             # after they agree: backup, switch, verify, auto-rollback
```

`ok: false` → run or report `next`. `upToDate: true` with a `next` means a new major: ask before running it. Never hand-edit versions.

## 8. Zotero

Ask the user for a key from https://www.zotero.org/settings/keys/new (library read access) and let them paste it into the terminal, not the chat.

```sh
printf '%s' "$ZOTERO_KEY" | bun run zotero:link --project "<name or id>" --api-key-stdin --json
bun run zotero:status --json     # items > 0, no lastError
bun run zotero:sync --json       # force a sync now
```

Tell them to add `\bibliography{zotero}` (or `\addbibresource{zotero.bib}`). From the MCP: `zotero_search`, `zotero_cite` (then `overleaf_edit_file`).

## 9. Troubleshooting (doctor first)

1. `bun run --silent doctor --json`; run the first failing `fix`; rerun.
2. Still failing: `bun run logs <service>` (`sharelatex`, `mcp`, `caddy`, `mongo`, `backup`).
3. Common cases:
   - `docker-running` fails: start Docker (Docker Desktop, or `colima start`).
   - `ports` fails: rerun setup with the printed `--port` / `--https-port` / `--http-port`.
   - `tls` fails on a public domain: DNS must point here and 80/443 must reach Caddy; `bun run logs caddy`.
   - Compile fails with `File 'x.sty' not found`: `bun run texlive x.sty --json`.
   - Tools missing in Claude: restart the client or `/mcp`; check `claude mcp list`.
   - Every tool returns a login redirect (local): stack down or admin login wrong; doctor, then `bun run up`.
4. Wipe and start over only when the user explicitly asks: `bun run reset --yes`.
