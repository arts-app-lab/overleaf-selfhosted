# Overleaf, self-hosted, with an MCP server

Overleaf Community Edition in Docker, TeX Live that compiles real documents, and an MCP server so Claude (or any MCP client) can list, read, edit, compile and manage projects. Duplicate this repo, run one command, done. Every task is `bun run <task>`.

Needs Docker (Compose v2) and [Bun](https://bun.sh). Nothing else. Overleaf's image is amd64-only: on Apple Silicon or other ARM machines it runs under emulation (Docker Desktop and Colima handle this automatically), which works but compiles more slowly. Host it on an x86 server for real use.

## Host it for a group

On a Linux server with Docker, DNS for your domain pointing at it, and ports 80/443 open:

```bash
bun run setup --domain overleaf.example.com
```

Ports 80/443 already taken (on macOS, Tailscale often holds 443)? Add `--https-port 8443` (and `--http-port 8080`); the URL becomes `https://<domain>:8443`. Let's Encrypt needs the real 80/443, so a moved port suits `--domain localhost`, internal names (Caddy's local CA) or a forwarder that maps 443 to it.

That starts Overleaf, Mongo and Redis, Caddy with an automatic Let's Encrypt certificate, and the MCP server at `https://overleaf.example.com/mcp`. It creates the admin account and prints the MCP connection details.

Everyone connects with the URL alone and signs in with **their own Overleaf account** (OAuth), so the MCP acts as them and sees only their projects:

- **Claude (claude.ai, Desktop, mobile):** Settings → Connectors → Add custom connector, URL `https://overleaf.example.com/mcp`, then Connect and sign in with your Overleaf email and password.
- **Claude Code:** `claude mcp add --transport http overleaf https://overleaf.example.com/mcp`, then `/mcp` → Authenticate.

`bun run mcp:config` prints these again (`--json` for scripts), plus the admin token form for automation.

Add people with `bun run user:add someone@example.com`; it prints a link where they set their password (no mail server needed). To have Overleaf email invites and password links instead, see [Email](#email-optional).

**Using an AI agent to set this up?** Open Claude Code (or another agent) in the repo and say "set this up". [AGENTS.md](AGENTS.md) has its instructions, Claude Code also picks up the in-repo skill in [.claude/skills/overleaf-selfhosted](.claude/skills/overleaf-selfhosted/SKILL.md), and [llms.txt](llms.txt) is the short map.

## Run it just for yourself

```bash
bun run setup
```

Overleaf at http://127.0.0.1:8600. Open Claude Code in this folder and approve the `overleaf` MCP server from `.mcp.json` (it runs over stdio with `bun`).

## Tasks

| Task | Command |
| --- | --- |
| First install (local, or `--domain d` to host; `--email`, `--port`, `--https-port`, `--http-port` optional) | `bun run setup` |
| Health check: Docker, `.env`, containers, web, MCP, TLS, ports, backups, Zotero; prints the fix for each failure (`--json`) | `bun run doctor` |
| Start / apply `.env` changes | `bun run up` |
| Stop | `bun run down` |
| Containers and MCP connection details | `bun run status` |
| Logs (all, or one service: `bun run logs sharelatex`) | `bun run logs` |
| Add a user, get their set-password link | `bun run user:add a@b.com` |
| Send invite / password emails over SMTP (optional) | `bun run email:setup --host h --from "Overleaf <o@x>"` |
| Send a test email | `bun run email:test you@example.com` |
| MCP config to hand out (`--json` for scripts) / new admin token | `bun run mcp:config` / `bun run mcp:token` |
| Backup to `backups/<stamp>/` | `bun run backup` |
| Automatic backups every 6h, keep 14, optional offsite copy ([Backups](#backups)) | `bun run backup:schedule [--every 6h] [--keep 14] [--remote name:path]` |
| One scheduled-style backup now / list local and remote backups | `bun run backup:now` / `bun run backup:list` |
| Restore (a path, a stamp from `backup:list`, or `latest`) | `bun run restore latest --yes` |
| Upgrade Overleaf (backup, verify, roll back on failure; `--to X.Y.Z`, `--dry-run`, `--json`) | `bun run upgrade` |
| Import an Overleaf Toolkit install ([Migrating from Overleaf Toolkit](#migrating-from-overleaf-toolkit)) | `bun run restore --from-toolkit <tarball> --yes` |
| Wipe all projects and users | `bun run reset --yes` |
| Install a TeX package now | `bun run texlive <pkg or file.sty>` |
| Link a project to Zotero (key on stdin; `--group <id>`, `--collection <name>` optional) | `bun run zotero:link --project <name> --api-key-stdin` |
| Zotero links, item counts, last sync / sync now / unlink | `bun run zotero:status` / `bun run zotero:sync` / `bun run zotero:unlink --project <name>` |
| Tests (unit) / full hosted install check / toolkit import check | `bun run test` / `bun run test:e2e` / `bun run test:e2e:toolkit` |
| Browser extension: build / test / zips | `bun run extension:build` / `bun run extension:test` / `bun run extension:zip` |

## Email (optional)

Without a mail server everything still works: `user:add` prints the set-password link and project invites show up in the recipient's project list. To have Overleaf send activation, password-reset and project-invite emails:

```bash
bun run email:setup --host smtp.example.com --port 587 --user <smtp user> --from "Overleaf <overleaf@example.com>"
bun run email:test you@example.com
```

It prompts for the password without echoing it (or pipe it in with `--password-stdin`), writes the `OVERLEAF_EMAIL_*` variables to `.env`, and recreates the `sharelatex` container. `email:test` sends from inside the container with Overleaf's own mailer and settings. After that, `user:add` tells you the activation email went out and still prints the link as a fallback. Other flags: `--secure` (implicit TLS; automatic on port 465), `--no-verify-tls`, `--ignore-tls`, `--reply-to`, `--name`, `--logger`, `--test <addr>`. `--require-confirmation` makes new accounts confirm their address (off by default). `bun run email:setup --off` removes it all.

Common providers (any SMTP relay works; the `--from` domain must be verified with the provider):

| Provider | `--host` | `--port` | `--user` | Password |
| --- | --- | --- | --- | --- |
| Gmail / Google Workspace | `smtp.gmail.com` | 587 | your address | an [app password](https://myaccount.google.com/apppasswords) (needs 2-step verification) |
| AWS SES | `email-smtp.<region>.amazonaws.com` | 587 | SES SMTP username | SES SMTP password (not your AWS secret key) |
| Resend | `smtp.resend.com` | 465 | `resend` | an API key |
| Postmark | `smtp.postmarkapp.com` | 587 | server API token | the same server API token |

## Backups

`bun run backup:schedule` turns on the `backup` container (compose profile `backup`, added to `COMPOSE_PROFILES` next to `hosted`). It runs inside Docker, so there is no host cron or systemd: it backs up once on start and then every `BACKUP_INTERVAL` (`30m`, `6h`, `1d`). Each backup is `backups/scheduled/<stamp>/` with `mongo.archive.gz` (mongodump over the compose network), `sharelatex-data.tgz` (the `overleaf-data` volume, mounted read-only) and `env` (a copy of `.env`). It keeps the newest `BACKUP_KEEP` locally and on the remote. `--every`, `--keep` and `--remote` write `BACKUP_INTERVAL`, `BACKUP_KEEP` and `BACKUP_RCLONE_REMOTE` to `.env`; `--remote none` clears it, `--off` stops the schedule (backups stay). Every backup task takes `--json` for machine-readable output (see AGENTS.md). `BACKUP_DIR` moves the local folder. Logs: `bun run logs backup`.

**Offsite.** Set `--remote <rclone remote>:<path>` and every backup is copied there with [rclone](https://rclone.org/overview/) (S3, B2, Google Drive, SFTP, ...). Configure the remote either with a file, `BACKUP_RCLONE_CONFIG=/path/to/rclone.conf` in `.env` (make it with `rclone config`), or with rclone's env vars in `.env`, for example:

```sh
# S3 (or any S3-compatible store)         remote: s3:my-bucket/overleaf
RCLONE_CONFIG_S3_TYPE=s3
RCLONE_CONFIG_S3_PROVIDER=AWS
RCLONE_CONFIG_S3_ACCESS_KEY_ID=...
RCLONE_CONFIG_S3_SECRET_ACCESS_KEY=...
RCLONE_CONFIG_S3_REGION=us-east-1
# Backblaze B2                            remote: b2:my-bucket/overleaf
RCLONE_CONFIG_B2_TYPE=b2
RCLONE_CONFIG_B2_ACCOUNT=...
RCLONE_CONFIG_B2_KEY=...
```

Google Drive needs an OAuth token, so use the file: run `rclone config` on any machine with a browser, create a `drive` remote named `gdrive` (scope `drive.file`), and set `BACKUP_RCLONE_CONFIG` to that `rclone.conf` and `--remote gdrive:overleaf`.

**Secrets never leave the machine.** The `env` file (admin password, `MCP_TOKEN`, invite secret) is excluded from every upload; only the Mongo dump and the data archive go offsite. A restore from the remote therefore keeps your current `.env`, which is all it needs: users and projects live in Mongo. The uploaded data itself (projects, password hashes) is not encrypted by default; to encrypt it, point `--remote` at an rclone [crypt](https://rclone.org/crypt/) remote wrapping your bucket (`RCLONE_CONFIG_SECRET_TYPE=crypt`, `RCLONE_CONFIG_SECRET_REMOTE=s3:my-bucket/overleaf`, `RCLONE_CONFIG_SECRET_PASSWORD=<rclone obscure output>`, then `--remote secret:`), and keep the crypt password somewhere other than this server.

**Restore.** `bun run restore <stamp> --yes` finds the stamp in `backups/` or `backups/scheduled/`; a stamp that only exists on the remote is downloaded first. `latest` picks the newest local one.

## Upgrading

```bash
bun run upgrade --dry-run   # current and target version, image, release notes, the plan
bun run upgrade             # do it
bun run upgrade --json      # same, one JSON result on stdout (progress on stderr)
```

It never prompts, and every failure ends with the exact next command (in `--json`: the `next` field). The target defaults to the newest `sharelatex/sharelatex` release in your current major (from Docker Hub). `--to X.Y.Z` picks one; it refuses to skip a major (upstream migrates one major at a time) and only crosses into the next major from the newest release of the current one. The upgrade checks Overleaf is up and the admin can sign in, takes a backup, sets `OVERLEAF_VERSION` in `.env`, pulls `ghcr.io/<repo>:<target>-<lean|full>` (your `OVERLEAF_TEXLIVE` variant) when it is published or builds it locally when not, restarts, waits for `/status`, then checks the container runs the new image, the admin can sign in, and project and user counts are unchanged. If anything fails it puts the previous version back, restarts it, and prints the `bun run restore <stamp> --yes` command for the backup it just took. Read the release notes link it prints before a major upgrade.

**Versions.** The repo default lives in one place, `ARG OVERLEAF_VERSION` in `docker/Dockerfile`. `bun run setup` copies it into `.env`; compose (image tag `<version>-<variant>` and build args) and the Image workflow (tags `<version>`, `<version>-lean`, `<version>-full`, `latest`, `latest-full`) read it from there. A weekly workflow (`bump-overleaf.yml`) opens a PR when a newer release in the same major is out, and Dependabot (`.github/dependabot.yml`) handles GitHub Actions, the bun/rclone/mongo Dockerfile bases, Mongo/Redis/Caddy minors in compose and both `package.json` roots. Pulling such a change never upgrades a running install; `bun run upgrade` does. Old `.env` files with `OVERLEAF_LOCAL_TAG` (e.g. `6.3.0` or `6.3.0-full`) keep working: it still overrides the tag, and `upgrade` moves its version and keeps its suffix.

**Mongo and Redis** are left alone. Before switching, `upgrade` checks the running versions meet the target's minimums (Overleaf 6.x: MongoDB 8.0, Redis 7.4) and stops with instructions if not. Bump them by hand in `docker-compose.yml`, one Mongo major at a time, following upstream's [Updating MongoDB](https://docs.overleaf.com/on-premises/maintenance/updating-mongodb), after a backup.

## Migrating from Overleaf Toolkit

Move an [Overleaf Toolkit](https://github.com/overleaf/toolkit) install (users, projects, files, history) into this repo with one command:

```bash
bun run setup --domain overleaf.example.com        # 1. the new install (or plain bun run setup)
bun run restore --from-toolkit ./overleaf-export.tar.gz          # 2. dry run: shows what it found, changes nothing
bun run restore --from-toolkit ./overleaf-export.tar.gz --yes    # 3. import (--json for one result object)
```

It replaces every project and user on this install, so it refuses without `--yes`. With `--yes` it:

1. takes a `bun run backup` of the current install and prints its path (undo with `bun run restore <stamp> --yes`);
2. stops Overleaf, drops the `sharelatex` database and restores the toolkit's dump into this repo's `mongo` with `mongorestore` (inside the container), and flushes Redis (old sessions and queued edits);
3. replaces `data/` in the `overleaf-data` volume (user files, history, templates) with the toolkit's, in a one-off `sharelatex` container, owned by `www-data`;
4. starts Overleaf, which runs Overleaf's database migrations on start (e.g. 6.1.2 to 6.3.0), waits for `/status`, re-runs the migration step to confirm nothing is pending, and checks the user and project counts didn't change;
5. checks the admin in `.env` (`OVERLEAF_EMAIL`/`OVERLEAF_PASSWORD`) can sign in to the imported data, clears the MCP's saved session (the admin MCP signs in again by itself) and prints the counts.

**What it reads.** A `.tar` / `.tar.gz` file or a directory, with:

| | Accepted |
| --- | --- |
| Mongo | a `mongodump` of the `sharelatex` database: an `--archive` file named `*.archive` or `*.archive.gz` (gzip or not), or a `mongodump --out` directory `.../sharelatex/*.bson[.gz]` |
| Files | the toolkit's Overleaf data folder (`data/overleaf`, recognised by `data/user_files`, `data/history` or `data/template_files` inside it), or `overleaf-data.tar` holding `overleaf/...` |
| Version (optional) | `version` or `config/version` (the toolkit's) |

Two layouts are tested in CI: the tarball from [overleaf-runtime](https://github.com/arts-app-lab/overleaf-runtime)'s `scripts/backup.sh` (`mongo.archive.gz` + `overleaf-data.tar` + `version`), and a tarred toolkit folder (`dump/sharelatex/*.bson.gz` + `data/overleaf` + `config/version`). Raw MongoDB files (the toolkit's `data/mongo`) are not accepted: they can't move to another MongoDB, so take a dump. Compile caches (`data/compiles`, `data/cache`, `data/output`) are skipped if present. If you don't have a backup yet, make one in the toolkit folder on the old host:

```bash
bin/docker-compose stop sharelatex      # Overleaf flushes open edits to Mongo when it stops
bin/docker-compose exec -T mongo mongodump --quiet --archive --gzip --db sharelatex > mongo.archive.gz
tar --exclude=data/overleaf/data/compiles --exclude=data/overleaf/data/cache --exclude=data/overleaf/data/output \
  -czf overleaf-export.tar.gz mongo.archive.gz config/version data/overleaf
```

Read the files as a user who can (often root on the toolkit host, since they belong to `www-data`), copy the tarball over (it contains every project and password hash: keep it private), and run the import from this repo.

**Versions.** The toolkit's Overleaf must not be newer than this install (otherwise `bun run upgrade --to <its version>` first) and at most one major older (a 5.x toolkit works with 6.x here; older: upgrade the toolkit first). MongoDB and Redis here must meet Overleaf's minimums (6.x: MongoDB 8.0, Redis 7.4), checked before anything changes. A dump carries no `featureCompatibilityVersion`, so an older source MongoDB is fine: the data takes this MongoDB's (8.0); the import fails early if it is below 7.0, which Overleaf 6 refuses.

**After the import.**

- **Admin.** The CLI (`user:add`, `upgrade`) and the admin MCP token sign in as `OVERLEAF_EMAIL` from `.env`. Easiest: before importing, put an admin account of the toolkit instance and its password in `.env` as `OVERLEAF_EMAIL` / `OVERLEAF_PASSWORD`. Otherwise the import says so and lists the admins it found; set those two lines, or create the `.env` admin in the imported instance (`docker compose exec sharelatex bash -c 'cd /overleaf/services/web && node modules/server-ce-scripts/scripts/create-user.mjs --admin --email=<email>'`, open the printed link, set the password, put it in `.env`), then `bun run doctor`.
- **`OVERLEAF_SITE_URL`** must be the URL people use now, not the toolkit's (it goes into password-reset and invite links). Hosted: `bun run setup --domain <domain>` sets it; local: edit `.env`, then `bun run up`.
- Everyone signs in again (sessions don't carry over); MCP connectors (OAuth) reconnect. Pending project invitations from the toolkit may need re-sending. Extra TeX Live packages the toolkit image had: `bun run texlive <pkg>` or `bun run setup --texlive full`.

## How fast is setup

The Overleaf + TeX Live image is prebuilt by CI (`.github/workflows/image.yml`) and pulled, so setup time is your download speed; restarts take seconds. Measured in CI: upstream Overleaf is 858 MB, the default `lean` image 1.0 GB (347 packages, TeX Live installs in ~25 s), `full` 2.3 GB (3,728 packages, ~5 min). See [TeX Live](#tex-live). If the pull fails, setup builds the chosen image locally: a couple of minutes for `lean`, about 10 for `full`. If you duplicate the repo under another owner, run the Image workflow once and set `OVERLEAF_IMAGE_NAME=ghcr.io/<you>/<repo>` in `.env`.

## What is in `.env`

Written by `bun run setup`, gitignored, owner-only. `OVERLEAF_INVITE_TOKEN_SECRET`, `OVERLEAF_PORT`, `OVERLEAF_SITE_URL`, `OVERLEAF_DOMAIN` + `COMPOSE_PROFILES=hosted` and optionally `OVERLEAF_HTTPS_PORT` / `OVERLEAF_HTTP_PORT` (hosted only; `backup` is appended by `backup:schedule`), `MCP_TOKEN`, `ZOTERO_SECRET` (encrypts stored Zotero API keys), `OVERLEAF_VERSION` (changed by `bun run upgrade`), and the admin `OVERLEAF_EMAIL` / `OVERLEAF_PASSWORD` the MCP server signs in with. Optional: the `OVERLEAF_EMAIL_*` SMTP settings and `EMAIL_CONFIRMATION_DISABLED` (written by `bun run email:setup`), `OVERLEAF_TEXLIVE` (`lean` default, or `full`), `OVERLEAF_IMAGE_NAME`, `OVERLEAF_LOCAL_TAG` (legacy; overrides the whole tag), `TEXLIVE_PACKAGES`, `TEXLIVE_SCHEME`, `OVERLEAF_IMAGE` (the last three make `up` build locally), and the `BACKUP_*` / `RCLONE_CONFIG_*` settings from [Backups](#backups).

## The MCP server

Tools: status, list/select/create/rename/delete/download projects, invite collaborators, list/read/grep/write/edit/delete files, read images, history, diff, restore, compile and compile log, reference check, word count, and Zotero link/sync/search/cite. Details in [mcp-client/README.md](mcp-client/README.md).

Locally it runs over stdio, signs in as the admin with the password from `.env` and renews its own session.

Hosted it runs as the `mcp` container (`mcp-client/src/http.ts`, `hosted.ts`) behind Caddy and is an OAuth 2.1 authorization server per the MCP spec (`mcp-client/src/oauth/`): discovery at `/.well-known/oauth-protected-resource/mcp` and `/.well-known/oauth-authorization-server`, dynamic client registration, authorization code + PKCE, refresh tokens, all endpoints under `/mcp/oauth/` so they don't collide with Overleaf's `/login` and `/register`. The sign-in page checks the email and password by logging in to Overleaf and keeps only that Overleaf session (cookie jar) in the `mcp-session` volume, never the password. Each MCP session gets its own context and project selection. Tokens survive restarts; if Overleaf signs the user out, their tokens are dropped and the client asks them to sign in again. The shared `MCP_TOKEN` (`Authorization: Bearer`, or `/mcp/<token>`) still works and acts as the admin, for automation and CI.

## Zotero

Typing `\cite{` in the Overleaf editor offers every item in your Zotero library (or one collection). Overleaf CE builds `\cite` completions in the browser from the project's `.bib` files, so the MCP server keeps one file, `zotero.bib` by default, in each linked project in sync with Zotero:

1. Create a Zotero API key at <https://www.zotero.org/settings/keys/new>. Tick "Allow library access". Read-only is enough. For a group library, also give read access to that group.
2. Link the project. Every `zotero:*` task accepts `--json`. They never prompt when a flag or stdin is given:
   ```sh
   printf '%s' "$ZOTERO_KEY" | bun run zotero:link --project "My thesis" --api-key-stdin
   # optional: --group 123456  --collection "Thesis"  --file refs/zotero.bib  --format biblatex
   ```
3. Put `\bibliography{zotero}` (or `\addbibresource{zotero.bib}`) in the document.

From MCP clients the same commands are tools: `zotero_link`, `zotero_status`, `zotero_sync_now`, `zotero_search` (title, author, year or key; shows whether each item is in the bib) and `zotero_cite` (adds an item if needed and returns `\cite{key}`), plus `zotero_unlink`.

- **Live:** hosted, the `mcp` container subscribes to the [Zotero Streaming API](https://www.zotero.org/support/dev/web_api/v3/streaming_api) and resyncs within seconds of a change. As a fallback it polls every `ZOTERO_POLL_SECONDS` (default 120). A poll of an unchanged library costs one `304`, because syncs send `If-Modified-Since-Version` and only fetch items changed since the last library version. Locally (stdio) there is no background runner, so run `bun run zotero:sync` when you want an update.
- **Keys:** a Better BibTeX pinned key (`Citation Key: …` in the item's Extra field) or Zotero's native citation key is used when set. Otherwise the key comes from Zotero's export. Output is sorted and deterministic, so the file is only rewritten when something actually changed. After each write, open editors are told to re-index, as Overleaf does when you edit a `.bib` yourself.
- **Only the target file is touched.** It begins with `% Managed by Zotero sync — edits here are overwritten`. Put your own entries in another `.bib`.
- **Who writes:** the account that created the link. Over OAuth that is the user's own Overleaf session, kept in the `mcp` container. With `bun run zotero:link` or the MCP token it is the admin (`OVERLEAF_EMAIL`). Either way, that account must own the project or be a collaborator with "Can edit" (Overleaf → Share). If an OAuth user is signed out of Overleaf, syncing stops and `zotero_status` shows the error until they reconnect. Users see and manage only their own links; the admin token sees all of them.
- **Storage:** links and item caches live in the `mcp-session` volume (`/data/zotero`). API keys are encrypted with AES-256-GCM using a key derived from `ZOTERO_SECRET`, which setup generates. On older installs, rerun `bun run setup` to add it. `ZOTERO_SYNC=0` turns the background runner off.
- **Size:** Overleaf indexes at most about 6 MB of `.bib` per project, and a text doc is capped at about 2 MB. For very large libraries, link a collection instead of the whole library.

### Search Zotero while typing

A browser extension (Chrome, Edge, Firefox) in `extension/`. In the Overleaf editor, put the cursor inside `\cite{}` (or `\citep`, `\citet`, `\parencite`, `\textcite`, `\autocite`, `\footcite`, `\nocite`, ...) and press **Ctrl+Space** (on macOS too; Cmd+Space is Spotlight). A popup searches your Zotero library by title, author, year or key; ↑/↓ and Enter insert the key at the cursor (commas are handled in `\cite{a,b,}`), and the entry is added to the project's `.bib`. A second shortcut, **Alt+Z** by default (change it in the extension's settings), also works outside a cite and inserts `\cite{key}`. Outside a cite, Ctrl+Space stays Overleaf's own autocomplete.

It needs hosted mode (it calls the HTTP API below with your Overleaf login, from the Overleaf page itself) and a project linked to Zotero (above): ask Claude "link my Zotero to this project" or run `bun run zotero:link`. The popup tells you if the project isn't linked.

Build it, or download `overleaf-zotero-chrome.zip` / `overleaf-zotero-firefox.zip` from the latest `extension-v*` [release](https://github.com/arts-app-lab/overleaf-selfhosted/releases):

```bash
bun run extension:build   # unpacked: extension/dist/chrome and extension/dist/firefox
bun run extension:zip     # extension/dist/overleaf-zotero-{chrome,firefox}.zip
```

- **Chrome / Edge:** open `chrome://extensions` (`edge://extensions`), turn on Developer mode, click **Load unpacked**, pick `extension/dist/chrome` (or the unzipped Chrome zip).
- **Firefox (128+):** open `about:debugging#/runtime/this-firefox`, **Load Temporary Add-on**, pick `extension/dist/firefox/manifest.json` or the Firefox zip. Temporary add-ons are removed when Firefox restarts until the extension is signed on AMO.

The settings page opens after install (or click the toolbar icon). Enter your Overleaf URL, e.g. `https://overleaf.example.com`, click **Save and grant access**, allow the permission prompt, then reload your project tab. The extension asks for no site access at install, runs only on `/project/*` pages of the URL you enter, and talks only to that site.

### HTTP API (for the browser extension)

The `mcp` container serves this under `/mcp/zotero/`, on the same origin as Overleaf. A request must carry the user's Overleaf session cookie (`credentials: "include"`) and the header `X-Requested-With: overleaf-zotero`. Its `Origin`, if sent, must be the Overleaf site (or listed in `ZOTERO_ALLOWED_ORIGINS`). The cookie is checked against Overleaf's `/user/personal_info` and project membership against `/project/<id>/entities`; both checks are cached for 60 s. No CORS headers are sent.

| Request | Response |
| --- | --- |
| `GET /mcp/zotero/status?projectId=…` | `{ linked: boolean, file?: string, items?: number, lastSync?: string }` |
| `GET /mcp/zotero/search?projectId=…&q=…&limit=20` | `{ results: [{ key, title, authors, year, type, inBib }] }`. This searches the locally synced items, with no Zotero round trip. |
| `POST /mcp/zotero/cite` with `{ projectId, key }` (citation key or Zotero item key) | `{ key, added }`. For collection links, an item from outside the collection is fetched, appended and kept. |

Errors: `401 {error:"not signed in"}`, `404 {error:"project not linked"}` (also returned when the user cannot read the project), `403` when the header or origin is wrong, `400` for bad input.

## TeX Live

The upstream image ships TeX Live's minimal scheme: roughly 150 packages, enough for a blank `article` and little else. Two prebuilt images add to it:

| Variant | Tag | Packages | What it is |
| --- | --- | --- | --- |
| `lean` (default) | `<version>-lean` (also `<version>`, `latest`) | ~350 | `collection-latexrecommended` + `collection-fontsrecommended` plus a cherry-picked list: biblatex/biber, TikZ/pgfplots, siunitx, booktabs, cleveref, enumitem, algorithm2e/algorithmicx, tcolorbox, mhchem, beamer + metropolis, IEEEtran, acmart, elsarticle, revtex, llncs. See [`docker/texlive/lean.txt`](docker/texlive/lean.txt). |
| `full` | `<version>-full` (also `latest-full`) | ~3,700 | Eight collections: `latexrecommended`, `latexextra`, `fontsrecommended`, `bibtexextra`, `mathscience`, `pictures`, `publishers`, `langenglish` ([`docker/texlive/full.txt`](docker/texlive/full.txt)). |

CI compiles every file in [`docker/samples/`](docker/samples) (biblatex article, Beamer deck, IEEEtran, acmart, elsarticle, revtex, LNCS, TikZ/pgfplots figure, siunitx table, fontspec under XeLaTeX and LuaLaTeX) inside each image before publishing it; `bun run test:texlive [image] [--json]` runs the same check locally.

- **Pick the full image:** `bun run setup --texlive full` (or `OVERLEAF_TEXLIVE=full` in `.env`, then `bun run up`). Back to lean: `--texlive lean`.
- **Need one more package now:** `bun run texlive algorithm2e`, or paste the missing file from the error: `bun run texlive algorithm2e.sty` finds its package. This installs into the running container and is lost when it is recreated. `--json` gives machine-readable output.
- **Keep it permanently:** add the package to `TEXLIVE_PACKAGES` in `.env` (space separated, installed on top of the chosen variant) and run `bun run up`. Any `TEXLIVE_*` or `OVERLEAF_IMAGE` setting makes `bun run up` build locally instead of pulling, and the package survives restarts, pulls and reboots. If it is broadly useful, send a PR adding it to `docker/texlive/lean.txt`.
- **Everything:** set `TEXLIVE_SCHEME=scheme-full` in `.env` and rerun `bun run up`. Expect several GB and a long build.

A compile that fails with `File 'something.sty' not found` is this, not a bug in the document: `bun run texlive something.sty`, or switch to `full`.

## Security

Community Edition runs LaTeX compiles without a sandbox. Anyone who can compile a project has full access inside the `sharelatex` container, including the data volume and the network. Locally every port binds to 127.0.0.1. Hosted mode puts Caddy (HTTPS) in front, but Overleaf accounts are still the only gate, so host it for people you trust and read upstream's note on [Sandboxed Compiles](https://docs.overleaf.com/on-premises/configuration/overleaf-toolkit/server-pro-only-configuration/sandboxed-compiles) before you consider it.

`.env` holds the admin password and `MCP_TOKEN`; anyone with the token acts as the admin through the MCP server, so give people the OAuth URL instead and keep the token for automation. Rotate it with `bun run mcp:token` (OAuth users are unaffected). The `mcp-session` volume holds each OAuth user's live Overleaf session and hashed tokens. `.session/session.json` holds a live session cookie. Both are gitignored and written with owner-only permissions.

## Layout

- `package.json` / `scripts/cli.ts`: every `bun run` task. `scripts/email.ts`: `email:setup` / `email:test`. `scripts/e2e.ts`, `scripts/e2e-email.ts`: the hosted install and SMTP checks CI runs (`docker/mailpit.ci.yml` is CI's mail catcher).
- `docker-compose.yml`: Overleaf (`OVERLEAF_VERSION` + TeX Live), Mongo replica set, Redis; plus `mcp` and `caddy` under the `hosted` profile and `backup` under the `backup` profile. Data lives in named volumes.
- `scripts/upgrade.ts`: `bun run upgrade` and the weekly default bump.
- `scripts/backup.ts` + `docker/backup/`: backup, restore and the scheduled backup container (mongo tools + rclone).
- `docker/Dockerfile`: TeX Live on the upstream image, package lists in `docker/texlive/{lean,full}.txt`, test documents in `docker/samples/`. `docker/Caddyfile`: HTTPS, `/mcp*` and `/.well-known/oauth-*` routing to the MCP server.
- `mcp-client/`: the MCP server (fork of [overleaf-claude-mcp](https://github.com/MarvelCollin/overleaf-claude-mcp)), run from TypeScript source by bun.
- `extension/`: the Zotero search browser extension (Manifest V3, TypeScript, bundled by `bun build`).
- Overleaf's own source is not vendored; read it at [overleaf/overleaf](https://github.com/overleaf/overleaf) (match the tag to `OVERLEAF_VERSION`).

## License

Root files are MIT (see [LICENSE](LICENSE)). `mcp-client/` is MIT, forked from MarvelCollin/overleaf-claude-mcp. The official Overleaf image has its own terms.
