# Overleaf MCP server (self-hosted)

The MCP server for the self-hosted Overleaf Community Edition in this repository. Claude (or any MCP client) can list projects, read and edit LaTeX, compile, read the log, pull the PDF, look at history, and keep a Zotero library in sync.

**Setting it up or connecting a client? Start at the root: [README](../README.md) for people, [AGENTS.md](../AGENTS.md) for coding agents.** Everything is a `bun run <task>` at the repository root; there is nothing to install or build here by hand.

It is a fork of [MarvelCollin/overleaf-claude-mcp](https://github.com/MarvelCollin/overleaf-claude-mcp), changed to sign in to the local instance with the admin email and password from the root `.env` (or, hosted, as each person through OAuth), to renew its own session, and to add project management and Zotero tools. It runs from TypeScript source with [bun](https://bun.sh); it is not published to npm.

## How it runs

| Mode | Started by | Transport | Signs in as |
| --- | --- | --- | --- |
| Local | Claude Code from the repo root, via `.mcp.json` (`bun mcp-client/src/index.ts`) | stdio | the admin in the root `.env` |
| Hosted | the `mcp` container (`bun run setup --domain <domain>`), behind Caddy at `https://<domain>/mcp` | streamable HTTP (`src/http.ts`) | each person via OAuth, or the admin with `MCP_TOKEN` |

`bun run mcp:config` at the root prints the exact client settings for your install. `bun run doctor` checks that it is reachable.

How a local session comes to exist:

1. On the first tool call the server reads `.env` from its working directory (the repo root) and signs in with `OVERLEAF_EMAIL` / `OVERLEAF_PASSWORD`.
2. The `overleaf.sid` cookie Overleaf returns is stored in `.session/session.json`.
3. When Overleaf answers with a login redirect, the server signs in again once and retries. A cookie due to expire within twelve hours is renewed before use. Logins are limited to three a minute so a wrong password cannot loop.

To force a fresh login, delete `.session/session.json`.

## How to trigger it

There is no slash command and nothing to type. Claude reads the tool descriptions and calls them when your request matches. Mentioning Overleaf, or a project or file you already selected, is enough.

If Claude does not reach for the tools, the usual causes are: you did not restart after registering, or no project is selected yet. Ask "what Overleaf project is selected?" to check.

### Tools

| Tool | Purpose |
| --- | --- |
| `overleaf_status` | Session health, expiry, and current selection |
| `overleaf_set_session` | Replace an expired session with a fresh browser cookie |
| `overleaf_project_url` | Browser URL for the selected project |
| `overleaf_list_projects` | List projects, marking the selected one |
| `overleaf_select_project` | Pick the active project by id or name |
| `overleaf_current_project` | Show which project is selected |
| `overleaf_create_project` | Create a blank project and select it |
| `overleaf_rename_project` | Rename a project |
| `overleaf_delete_project` | Trash a project, or delete it for good with `permanent: true`; requires `confirm: true` |
| `overleaf_download_project` | Save the whole project as a zip |
| `overleaf_invite_collaborator` | Invite an email address as `readOnly`, `readAndWrite` or `review` |
| `overleaf_list_files` | Full file and folder tree |
| `overleaf_read_file` | Read a text file, with `startLine`/`endLine` paging and an `outline` mode |
| `overleaf_read_image` | View a figure inline |
| `overleaf_download_file` | Save any file locally, including compilation artifacts such as `output.log` |
| `overleaf_grep` | Regex search across the project |
| `overleaf_write_file` | Create or overwrite a text file |
| `overleaf_edit_file` | Exact string replacement inside a file |
| `overleaf_upload_file` | Upload any local file, text or binary, straight from disk |
| `overleaf_create_folder` | Create a folder and any missing parents |
| `overleaf_rename` | Rename a file or folder |
| `overleaf_move` | Move a file or folder |
| `overleaf_delete` | Delete an entry, requires `confirm: true` |
| `overleaf_history` | Recent versions: who changed what, and when |
| `overleaf_file_at_version` | Read a file as it was at a past version |
| `overleaf_diff` | What changed in a file between two versions |
| `overleaf_restore_file` | Roll a file back, requires `confirm: true` |
| `overleaf_compile` | Server side compile, with page count and output artifacts |
| `overleaf_compile_log` | Parsed LaTeX errors and warnings with `file:line`, filtering and paging |
| `overleaf_check` | Dangling `\ref`, undefined `\cite`, duplicate labels, uncited entries |
| `overleaf_download_pdf` | Compile and save the PDF |
| `overleaf_word_count` | Compiled word count |
| `zotero_link` | Keep a `.bib` file in a project in sync with a Zotero library or collection |
| `zotero_status` | Links, item counts, last sync and last error |
| `zotero_sync_now` | Pull Zotero changes now |
| `zotero_search` | Search the linked library |
| `zotero_cite` | Return `\cite{key}` for an item (and make sure it is in the `.bib`) |
| `zotero_unlink` | Stop syncing; the `.bib` stays |

`overleaf_select_project` takes a project id or any part of a project name. If the name matches more than one project it lists the candidates instead of guessing. `overleaf_delete` refuses to run unless `confirm` is true, so Claude cannot delete a file by accident.

#### Edits are checked for silent damage

`overleaf_write_file` and `overleaf_edit_file` compare the file before and after every write and report anything that changed beyond wording: a number that moved or vanished, a dropped `\cite`, `\ref` or `\label`, an unbalanced `\begin`. Rewording a paragraph passes silently. Losing a figure from a table, or a citation from a sentence, comes back as a warning on the tool result, so a prose edit cannot quietly corrupt a manuscript.

#### Refreshing an expired session without leaving Claude

With `OVERLEAF_EMAIL` and `OVERLEAF_PASSWORD` set (the normal self-hosted case) the server signs in again by itself and you never need this. Otherwise, paste a fresh session cookie (`overleaf.sid` on a self-hosted instance) and ask Claude to call `overleaf_set_session`. The cookie is verified against Overleaf before it replaces the stored one, and nothing has to be restarted.

#### Reading a large compile log

`overleaf_compile_log` parses the log rather than truncating it. Every entry carries the file and line it came from, including the line range of an overfull box, and entries are tallied by kind and by file first so a paper with hundreds of benign warnings does not bury the three that matter:

```
0 error(s), 251 warning(s) in the whole log

by kind:
   187  overfull-hbox
    61  package-warning
     3  undefined-reference

by file:
   201  sections/results.tex
    50  main.tex

showing 1-40 of 251 matching entr(ies)
- sections/results.tex:412-414  Overfull \hbox (36.51074pt too wide) in paragraph at lines 412--414
...
40 more. Pass offset 40.
```

Narrow it with `severity`, `kind` and `file`, and page through it with `limit` and `offset`. `overleaf_check` answers the reference questions directly, so you do not have to mine the log for them.

#### Uploading large content

`overleaf_upload_file` takes a `localPath` and works for text as well as binaries. Prefer it over `overleaf_write_file` whenever the content is already on disk: a 120 KB `results.tex` is sent straight from the file instead of being retyped as a tool argument.

---

## Troubleshooting

Start with `bun run doctor` at the repo root: it checks Docker, `.env`, the containers, the web UI, the MCP server, TLS and ports, and prints the exact `bun run ...` fix for anything that fails.

- **Anything failing inside Claude:** call `overleaf_status`. It reports whether the session is alive, when it expires, and what is selected.
- **Every tool returns a login redirect:** the stack is down or the admin login in `.env` is wrong. `bun run doctor`, then `bun run up`. Deleting `.session/session.json` forces a fresh login.
- **Claude does not see the tools:** restart Claude after adding the server (`claude mcp list`, or `/mcp` in Claude Code).
- **A tool suddenly fails on one endpoint:** Overleaf may have changed it. `bun run recon` (in this folder) probes each endpoint read-only and names the call that broke.

## How it works

The file tree comes from Overleaf's socket connection, because that is the only source that carries entity ids, and ids are what writes need. The handshake is `GET /socket.io/1/?projectId=<id>`, which is socket.io 0.9 framing; the server then pushes `joinProjectResponse` with the whole project including `rootFolder`, doc ids and file hashes. The tree is cached for `OVERLEAF_TREE_TTL_MS` (default 15s) and invalidated after every write.

Text files are read per document, so a read always reflects the current state. `overleaf_grep` fetches the documents directly for projects up to `OVERLEAF_DOC_GREP_LIMIT` docs, which avoids downloading the PDFs and figures that a project archive would drag along; past that limit it falls back to one archive download.

`overleaf_read_file` stops at `OVERLEAF_MAX_READ_CHARS`. Rather than dumping a prefix, it returns a structure outline of the file, listing every `\section`, `\label`, `\caption`, float and `\input` with its line number, which is usually what a large file was being opened for; `startLine` and `endLine` then fetch the part you want. Pass `outline: true` to get that outline for a file of any size. Asking for a path that does not exist suggests the closest real ones rather than dumping the whole file list.

Compiles are cached for `OVERLEAF_COMPILE_TTL_MS` (default 120s) and invalidated by every write, so reading the log, downloading the PDF and running `overleaf_check` in a row costs one compile rather than three. Every result says whether it was recompiled or reused, and `refresh` forces a new compile. Compilation artifacts are not part of the project file tree, so `overleaf_download_file` recognises `output.log`, `output.blg`, `output.chktex` and the rest and fetches them from the compile output instead.

The log parser reverses TeX's 79 column line wrapping before it reads anything, tracks the `(file` and `)` markers as a stack so every message is attributed to the file that was open, and reads the line numbers TeX actually prints: `on input line N` for warnings, `at lines N--M` for boxes, `l.N` for errors, and the `file:line:` prefix when `-file-line-error` is on.

Writes go through the upload endpoint. Uploading over an existing name is an in place update: the entity id is preserved, so Overleaf history and anyone else in the document keep working. Missing parent folders are created first.

Because a write replaces a whole document, there is a guard against clobbering someone else's work. The server remembers a hash of every file it reads. If you then write to that file and Overleaf's copy no longer matches what was read, the write is refused:

> "sections/results.tex" changed on Overleaf since you last read it, so writing now would discard those edits.

Read the file again to pick up the change, or pass `force` to overwrite deliberately. If something does get overwritten, `overleaf_history` shows the versions and `overleaf_restore_file` rolls it back.

## Verified endpoints

Confirmed live against a real account, not assumed:

| Operation | Call | Notes |
| --- | --- | --- |
| Project list | `GET /project` | `ol-prefetchedProjectsBlob` meta tag |
| CSRF | `GET /project` | `ol-csrfToken` meta tag, resent as `x-csrf-token` |
| New project | `POST /project/new` | returns `project_id` |
| Rename project | `POST /project/:id/rename` | body `{newProjectName}` |
| Trash project | `POST /project/:id/trash` | reversible from the dashboard |
| Delete project | `DELETE /project/:id` | permanent |
| Invite | `POST /project/:id/invite` | body `{email, privileges}` |
| Sign in (self-hosted) | `GET /login` then `POST /login` | CSRF from `ol-csrfToken`, body `{email, password}` |
| File tree | `GET /socket.io/1/?projectId=` then websocket | `joinProjectResponse` |
| Paths only | `GET /project/:id/entities` | cheap, no ids |
| Read doc | `GET /project/:id/doc/:docId/download` | plain text |
| Read binary | `GET /project/:id/blob/:hash` | hash comes from the tree |
| Archive | `GET /project/:id/download/zip` | used for grep |
| Create or overwrite | `POST /project/:id/upload?folder_id=` | multipart, field `qqfile` |
| Create doc or folder | `POST /project/:id/doc`, `POST /project/:id/folder` | body `{name, parent_folder_id}` |
| Rename | `POST /project/:id/:type/:entityId/rename` | 204 |
| Move | `POST /project/:id/:type/:entityId/move` | 204, body `{folder_id}` |
| Delete | `DELETE /project/:id/:type/:entityId` | 204 |
| Compile | `POST /project/:id/compile` | returns `outputFiles` and `clsiServerId` |
| Word count | `GET /project/:id/wordcount` | |
| History | `GET /project/:id/updates?min_count=` | version ranges, authors, changed paths |
| Version content | `GET /project/:id/diff?pathname=&from=V&to=V` | equal from and to returns the whole file |
| Diff | `GET /project/:id/diff?pathname=&from=&to=` | segments keyed `u`, `i`, `d` |

`:type` is `doc`, `file` or `folder`.

## Scripts

Run in this folder (`cd mcp-client`). The root `bun run test` runs `test` and `typecheck` for you.

| Command | What it does |
| --- | --- |
| `bun run test` | Offline parser/checker assertions, the OAuth flow against a fake Overleaf, Zotero sync against a mock API |
| `bun run typecheck` | Type-check the sources |
| `bun scripts/verify-startup.mjs` | Start the server over stdio and check every expected tool is registered (CI runs this) |
| `bun run recon` | Read-only probe of every endpoint (needs the stack running) |
| `bun run mcp-check` | Drive the server as a real MCP client |
| `bun run smoke` | End-to-end write test in a throwaway project (`claude-mcp-smoketest`, left behind) |
| `bun run live-check` | Self-hosted end to end: create, TikZ compile, rename, zip, invite, trash, password re-login |
| `bun run feature-check` | Creates its own project and asserts compile, log, check |
| `bun run read -- "<project>" [path]` | Print a project's tree and section headings, or one file |
| `bun run start:http` | The hosted HTTP server, for local debugging |

## Configuration

All optional. A `.env` in the server's working directory is loaded on startup; with the root `.mcp.json` that is the repository root, so the stack's `.env` is the one that counts.

| Variable | Default | Meaning |
| --- | --- | --- |
| `OVERLEAF_BASE_URL` | `http://127.0.0.1:$OVERLEAF_PORT` when the root `.env` is loaded | The Overleaf instance to talk to. The hosted `mcp` container uses `http://sharelatex` |
| `OVERLEAF_EMAIL` | unset | With `OVERLEAF_PASSWORD`, sign in to a self-hosted instance and renew the session automatically |
| `OVERLEAF_PASSWORD` | unset | See above. Written by `bun run setup` in the repo root |
| `OVERLEAF_SESSION_COOKIE` | unset | A browser session cookie to adopt at startup |
| `OVERLEAF_HOME_DIR` | `~/.overleaf-claude-mcp` | Where the session and selection live (the root `.mcp.json` sets `.session`) |
| `OVERLEAF_SESSION_FILE` | `$OVERLEAF_HOME_DIR/session.json` | |
| `OVERLEAF_MAX_READ_CHARS` | `60000` | Point at which `overleaf_read_file` returns an outline instead |
| `OVERLEAF_COMPILE_TTL_MS` | `120000` | How long a compile result is reused before recompiling |
| `OVERLEAF_DOC_GREP_LIMIT` | `40` | Above this many docs, grep uses the archive |
| `OVERLEAF_TREE_TTL_MS` | `15000` | File tree cache lifetime |
| `OVERLEAF_SOCKET_TIMEOUT_MS` | `20000` | |

## Project

* [Changelog](CHANGELOG.md)
* [Contributing](CONTRIBUTING.md)
* [Security policy](SECURITY.md)
* [MIT licensed](LICENSE), fork of [MarvelCollin/overleaf-claude-mcp](https://github.com/MarvelCollin/overleaf-claude-mcp)

## Limits

None of this is a supported API, and Overleaf can change it at any time. Use it against your own instance. Real time collaborative editing is not implemented: writes replace a whole document rather than sending character level operations, so avoid writing to a file while someone else is typing in it.
