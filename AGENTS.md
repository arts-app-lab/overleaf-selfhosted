# Instructions for AI agents (Claude Code, Codex, ...)

This repo is self-hosted Overleaf Community Edition plus an MCP server for it. Every operation is a `bun run <task>`. Do not use ssh, do not hand-edit `docker-compose.yml` values (they come from `.env`), and never print or commit `.env`, `MCP_TOKEN`, or `OVERLEAF_PASSWORD`.

Start every session, and every "it doesn't work", with `bun run doctor --json` (below). Claude Code: the skill in `.claude/skills/overleaf-selfhosted/SKILL.md` has step-by-step recipes; `llms.txt` is the one-page map.

## Health check first: `bun run doctor`

Non-interactive; changes nothing. `bun run --silent doctor --json` prints one object `{"ok":bool,"failed":[names],"checks":[{name, ok, detail, fix, warn?, skipped?}]}` and exits 1 if any check fails. `fix` is the exact command to run (null when nothing to do); run the first failing check's `fix`, then rerun doctor. Checks: `docker`, `docker-running`, `env` (required keys set; values never printed), `site-url` (hosted: `OVERLEAF_SITE_URL` matches domain + HTTPS port), `mcp-deps`, `containers`, `image` (pulled from the registry vs built locally), `ports` (Overleaf port, and 443/80 or the configured ones, taken by something other than this stack), `web` (`/login` 200), `mcp` (hosted: `/healthz` in the container), `tls` (hosted: DNS, `/login` 200 over HTTPS, certificate, `/mcp` 401, OAuth metadata), `backups` (schedule on and recent; `warn` when off), `zotero` (link errors). Before setup it still reports Docker and port conflicts, so run it first to choose setup flags.

## Set it up for the user

1. Run `bun run doctor` (fine before setup: it reports Docker and port conflicts). Prerequisites: `docker compose version` (Compose v2) and `bun --version`. If Bun is missing: `curl -fsSL https://bun.sh/install | bash`. If Docker is missing, tell the user; don't install a daemon silently.
2. Ask one question if it isn't clear: **just for them on this machine, or hosted for a group?** Hosted needs a domain whose DNS points at this server and ports 80/443 open.
3. Run it:
   - Local: `bun run setup`
   - Hosted: `bun run setup --domain <domain>` (optionally `--email <admin email>`)
   - 443 or 80 taken (doctor's `ports` check; on macOS often Tailscale): add `--https-port 8443` and/or `--http-port 8080`. They go to `.env` as `OVERLEAF_HTTPS_PORT` / `OVERLEAF_HTTP_PORT`, and the site and MCP URLs become `https://<domain>:8443`. Let's Encrypt needs the real 80/443, so use this with `--domain localhost`, an internal name, or a forwarder that maps 443 to it. Local Overleaf port taken: `--port 8601`.
   - TeX Live: the default `lean` image covers typical papers, theses and Beamer. If the user needs broad package coverage (many unusual packages, `latexextra` styles), add `--texlive full` (bigger download).
   - If the image pull fails, setup falls back to a local build (minutes for lean, ~10 for full); say so before waiting on it.
4. Verify: `bun run --silent doctor --json` has `"ok": true` (it covers what follows). By hand, hosted: `curl -s -o /dev/null -w '%{http_code}' https://<domain>/login` is 200, `https://<domain>/mcp` without a token is 401 with a `WWW-Authenticate: Bearer resource_metadata=...` header, and `curl -s https://<domain>/.well-known/oauth-authorization-server` returns JSON (add `:<port>` after the domain with `--https-port`).
5. Connect the MCP (next section) and confirm with one real call, e.g. the `overleaf_status` tool.
6. Tell the user: the Overleaf URL, that the admin login is in `.env`, how to add people (`bun run user:add <email>` prints a set-password link; it also emails it once SMTP is set up), and the MCP connection details from `bun run mcp:config`.

## Add the MCP to Claude

`bun run mcp:config` prints the exact values for this install; `bun run mcp:config --json` prints them as JSON (`url`, `claudeCode`, `connector`, `admin`). Those two print the admin token in full because you asked; `setup` and `status` print it as `***` + last 4 when `CI` is set, and under GitHub Actions every printout registers it with `::add-mask::`. The forms:

- **People, hosted (default): OAuth with their own Overleaf account.** Nothing secret to hand out.
  - Claude Code: `claude mcp add --transport http overleaf https://<domain>/mcp`, then the user runs `/mcp`, selects `overleaf`, chooses Authenticate, and signs in with their Overleaf email and password in the browser page that opens.
  - Claude (claude.ai, Desktop, mobile): Settings → Connectors → Add custom connector, name `Overleaf`, URL `https://<domain>/mcp`, no OAuth fields, then Connect and sign in. The user has to do this themselves in the Claude app; you can't add a claude.ai connector or type their password from the terminal.
  - They need an Overleaf account first: `bun run user:add <email>` and send them the printed set-password link.
- **Automation / admin, hosted:** `claude mcp add --transport http overleaf-admin https://<domain>/mcp --header "Authorization: Bearer <MCP_TOKEN>"` (or the URL `https://<domain>/mcp/<MCP_TOKEN>`). This acts as the Overleaf admin; use it for scripts and CI, not for people.
- **Claude Code, local:** open Claude Code in this folder and approve `overleaf` from `.mcp.json`. For other folders, `bun run mcp:config` prints a `claude mcp add ... --scope user` line.
- **Claude Desktop, local:** `bun run mcp:config` prints a `claude_desktop_config.json` block (stdio via bun).

After `claude mcp add`, Claude Code needs a restart (or `/mcp`) to see the tools.

## Day to day

| Task | Command |
| --- | --- |
| Health check, with the fix for each failure | `bun run --silent doctor --json` |
| Start / apply `.env` changes | `bun run up` |
| Stop | `bun run down` |
| Logs | `bun run logs [service]` |
| Add a user | `bun run user:add <email>` |
| Optional SMTP for invite / password emails | `bun run email:setup --host <h> --port <p> --user <u> --from "Name <addr>"`, then `bun run email:test <addr>`. The user types the password at the prompt, or pipe it with `--password-stdin`; never put it on the command line. README has provider presets. |
| New admin MCP token (admin/automation clients must update; OAuth users unaffected). Prints the token: don't paste it into chat | `bun run mcp:token` |
| Backup / restore | `bun run backup` / `bun run restore <stamp or path or latest> --yes` |
| Upgrade Overleaf | see "Upgrade Overleaf" below |
| Move an Overleaf Toolkit install here | see "Migrate from Overleaf Toolkit" below |
| Automatic backups (in Docker, no cron), optional offsite via rclone | `bun run backup:schedule [--every 6h] [--keep 14] [--remote name:path]`; `bun run backup:now`; `bun run backup:list` |
| Missing LaTeX package (`File 'x.sty' not found`) | `bun run texlive x.sty --json` (resolves and installs the package now); add the printed package to `TEXLIVE_PACKAGES` in `.env` + `bun run up` to keep; many missing → `bun run setup --texlive full` |
| Switch TeX Live image | `bun run setup --texlive full` or `--texlive lean` |
| Zotero links: list / sync now / unlink | `bun run zotero:status --json` / `bun run zotero:sync --json` / `bun run zotero:unlink --project <name> --json` |
| Wipe everything | `bun run reset --yes`, **only when the user explicitly asks** |

## Backups (agent path)

All backup tasks are non-interactive and take `--json`: stdout is then one JSON object, `{"ok":true,...}` or `{"ok":false,"error":...,"next":"<command to run next>"}`, with exit code 1 on failure. Progress goes to stderr.

```sh
# 1. Turn on automatic backups (every 6h, keep 14). Add --remote <rclone remote>:<path> for offsite;
#    configure the remote first (README "Backups"); the .env copy is never uploaded.
bun run backup:schedule --every 6h --keep 14 --json
# 2. Take one now and get its stamp
bun run backup:now --json            # {"ok":true,"stamp":"2026-01-01T000000Z","restore":"bun run restore ... --yes"}
# 3. See what exists, locally and on the remote
bun run backup:list --json           # {"ok":true,"local":[{"stamp":...,"hasEnv":true}],"remote":[...]|null}
# 4. Restore (replaces all projects and users: only when the user asks)
bun run restore <stamp|latest> --yes --json
# Stop the schedule (keeps existing backups)
bun run backup:schedule --off --json
```

## Upgrade Overleaf

Non-interactive; `--json` prints one result object on stdout (`ok`, `current`, `target`, `image`, `prebuilt`, `releaseNotes`, `backup`, `restore`, `error`, `next`), progress on stderr.

```bash
bun run --silent upgrade --dry-run --json   # 1. plan: show the user current -> target, releaseNotes, and prebuilt (false = local build, slow)
bun run --silent upgrade --json             # 2. after they agree: backup, switch, verify, auto-rollback
```

- `upToDate: true` with `next: "bun run upgrade --to X.Y.Z"` means a new major is out: show the release notes and ask before running `next`.
- `ok: false`: run or report `next` exactly (e.g. Mongo too old, Overleaf not running). If `rolledBack: true`, the old version is running again; `restore` restores the pre-upgrade backup if data looks wrong, **only when the user agrees** (it replaces all data).
- Never hand-edit versions in compose or the Dockerfile, and don't bump Mongo/Redis unless asked.

## Migrate from Overleaf Toolkit

Non-interactive; replaces every project and user here, so run it **only when the user asks**. `--json` prints one object on stdout (`ok`, `format`, `sourceVersion`, `targetVersion`, `backup`, `restore`, `users`, `projects`, `migrations`, `mongo`, `admin {email, exists, signIn, admins}`, `siteUrl`, `next`), progress on stderr. Full description, accepted layouts and the export recipe for the old host: README "Migrating from Overleaf Toolkit".

```sh
# 0. The new install exists (bun run setup [--domain d]) and is running. Ideally the user puts an admin
#    of the toolkit instance in .env first (OVERLEAF_EMAIL / OVERLEAF_PASSWORD); you don't type passwords.
# 1. Dry run: detects the layout and versions, changes nothing (exits 1 asking for --yes)
bun run --silent restore --from-toolkit <tarball|dir> --json
# 2. Import: backup of the current install, mongorestore, files into the volume (www-data), restart, migrations, counts
bun run --silent restore --from-toolkit <tarball|dir> --yes --json
```

- Input: a `.tar`/`.tar.gz` or directory with a mongodump of `sharelatex` (`*.archive[.gz]` or `.../sharelatex/*.bson[.gz]`) and the toolkit's `data/overleaf` (or `overleaf-data.tar`): overleaf-runtime's `scripts/backup.sh` output works as is. Raw `data/mongo` files are refused; the error's `next` is the export command to give the user for the old host.
- `ok: false`: run or report `next`. Failures after the safety backup put `next` = `bun run restore <stamp> --yes` (restores the install as it was before the import; ask first).
- `ok: true` with `admin.signIn: false`: the import worked but the `.env` admin can't sign in; `next` says what to do (set `OVERLEAF_EMAIL`/`OVERLEAF_PASSWORD` to one of `admin.admins`, or create the admin). Then `bun run --silent doctor --json`.
- Tell the user `siteUrl` must be the URL people use now (`bun run setup --domain <domain>` when hosted), that everyone signs in again, and that MCP connectors reconnect.

## Link Zotero (so `\cite{` autocompletes the user's library)

1. Ask the user to create a key at https://www.zotero.org/settings/keys/new ("Allow library access", read-only is enough; for a group library also allow that group). Let them paste it into the terminal themselves, not into chat, if possible.
2. Make sure the account that links can edit the project: with the CLI or the MCP token that is the admin (`OVERLEAF_EMAIL`); over OAuth it is the signed-in user. It must own the project or be invited as "Can edit" (Overleaf → Share). `overleaf_list_projects` shows what it can see.
3. Link (all flags, no prompts; `--json` for machine output; a failure prints what to do next):
   ```sh
   printf '%s' "$ZOTERO_KEY" | bun run zotero:link --project "<project name or id>" --api-key-stdin --json
   # options: --group <numeric id>  --collection "<name or key>"  --file zotero.bib  --format bibtex|biblatex
   ```
4. Check: `bun run zotero:status --json` shows `items` > 0 and no `lastError`. Tell the user to add `\bibliography{zotero}` (or `\addbibresource{zotero.bib}`) and that `zotero.bib` is overwritten on every Zotero change.
5. From MCP: `zotero_link`, `zotero_status`, `zotero_sync_now`, `zotero_search`, `zotero_cite` (returns `\cite{key}`; insert it with `overleaf_edit_file`), `zotero_unlink`. The extension HTTP API is documented in README "Zotero".

## Fix a compile that fails on a missing package

Copy-paste, replacing `foo.sty` with the file named in `File 'foo.sty' not found`:

```sh
bun run texlive foo.sty --json      # {"ok":true,"installed":["foo"],...,"next":"..."}; on failure "next" says what to do
# recompile (MCP tool overleaf_compile); to keep it after container recreation:
echo 'TEXLIVE_PACKAGES=foo' >> .env && bun run up    # append to an existing TEXLIVE_PACKAGES line instead if there is one
# many packages missing: bun run setup --texlive full
```

## Zotero search browser extension

Needs hosted mode and the Zotero API at `/mcp/zotero/*`. All tasks are non-interactive; add `--json` for a machine-readable result (`{ok, ...}`; on failure `{ok:false, error, next}`).

```bash
bun run extension:zip --json   # builds extension/dist/{chrome,firefox} and the two zips; prints their paths
bun install --cwd extension && (cd extension && bunx playwright install chromium chromium-headless-shell)  # once, for tests
bun run extension:test --json  # typecheck, unit, CodeMirror 6 browser test, packed-extension test
```

Installing it is the one step the user does by hand (browsers don't let a script install an extension). Tell them, with the real paths and their Overleaf URL filled in:

1. Chrome/Edge: open `chrome://extensions` (or `edge://extensions`), turn on Developer mode, click Load unpacked, choose `<repo>/extension/dist/chrome`. Firefox: open `about:debugging#/runtime/this-firefox`, Load Temporary Add-on, choose `<repo>/extension/dist/firefox/manifest.json` (gone after a Firefox restart).
2. On the settings page that opens, enter `https://<domain>`, click Save and grant access, allow the prompt.
3. Reload the Overleaf project tab, put the cursor inside `\cite{}` and press Ctrl+Space.

If the popup says the project isn't linked, link it (the `zotero:link` task or the MCP tool) and retry. Code: `extension/src` (`cite-context.ts` pure parsing, `page.ts` CodeMirror side, `content-core.ts` popup and API), tests in `extension/tests`.

## Working on the code

- `scripts/doctor.ts`: `bun run doctor` (each check returns `{name, ok, detail, fix}`; unit tests in `scripts/doctor.test.ts`). `scripts/urls.ts`: public/local origins (`OVERLEAF_HTTPS_PORT` aware) and secret masking.
- `scripts/cli.ts`: every task (`bun run upgrade` in `scripts/upgrade.ts`: the Overleaf version default is only `ARG OVERLEAF_VERSION` in `docker/Dockerfile`, installs carry `OVERLEAF_VERSION` in `.env`; backup/restore logic in `scripts/backup.ts`, the toolkit import (`restore --from-toolkit`) in `scripts/toolkit.ts`, checked in CI by `scripts/e2e-toolkit.ts`; the scheduled container is `docker/backup/`). Remote uploads must never include the `env` copy. `scripts/e2e.ts`: hosted install check (`bun run test:e2e` after `bun run setup --domain localhost`). `scripts/email.ts`: SMTP setup/test; CI checks it against Mailpit with `scripts/e2e-email.ts`.
- `mcp-client/src`: the MCP server, run from source by bun (no build step). `index.ts` = stdio, `http.ts` + `hosted.ts` = hosted (OAuth per user, or the admin bearer header / `/mcp/<token>`), `oauth/` = the OAuth server, sign-in page and token store (`/data/oauth.json`, per-user cookie jars in `/data/users/<id>/`). Restart the MCP client after edits; hosted: `bun run up` rebuilds the `mcp` container.
- `mcp-client/src/zotero/`: Zotero sync (API client, bib rendering, store, stream/poll runner in `service.ts`, extension API in `http-api.ts`, `mock-server.ts` for tests/CI). Tools in `src/tools/zotero.ts`, tasks in `scripts/zotero.ts`.
- TeX Live package lists: `docker/texlive/lean.txt` (default image) and `full.txt`. tlmgr does not pull a single package's LaTeX dependencies, so list them too. `bun run test:texlive <image> --json` compiles `docker/samples/*.tex` in an image; the Image workflow runs it on every PR touching `docker/` (amd64-only, so build there, not on arm64 Macs).
- `bun run test` runs unit tests and typecheck offline (`bun run extension:test` for `extension/`), including `mcp-client/src/cli/oauth-check.ts` (full OAuth flow against a fake Overleaf). CI (`.github/workflows/ci.yml`) also does a full hosted install and drives the MCP over HTTPS.
- Community Edition compiles are not sandboxed: anyone who can compile has root in the container. Don't open it to untrusted users.
