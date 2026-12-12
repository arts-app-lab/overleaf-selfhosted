# Changelog

All notable changes to this project are documented here. Format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), versioning follows [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## Unreleased

### Added

* All 38 tools declare the four MCP annotation hints (`readOnlyHint`, `destructiveHint`, `idempotentHint`, `openWorldHint`) so hosts can tell read-only tools from destructive ones and ask before the latter. `zotero_unlink`, deletes, writes, restores and local downloads that overwrite a file are marked destructive; the Zotero tools that reach zotero.org and `overleaf_invite_collaborator` are marked open-world
* `src/cli/annotations-check.ts`, part of `bun run test`: fails when a tool is missing a hint or a destructive tool loses its flag

### Changed

* The setup CLIs (`src/cli/shared.ts`) start `npm`, `npx`, `node` and `claude` without a shell. On Windows the `.cmd` shims go through `cmd.exe /d /c` explicitly; the arguments are fixed literals either way

## Fork: self-hosted Overleaf (0.3.0, 2026-10-07)

This copy lives in [arts-app-lab/overleaf-selfhosted](https://github.com/arts-app-lab/overleaf-selfhosted) under `mcp-client/` and targets a self-hosted Community Edition instance. Everything below applies on top of upstream's unreleased changes.

### Added

* Email and password login for self-hosted instances: set `OVERLEAF_EMAIL` and `OVERLEAF_PASSWORD` and the server signs in by itself, no cookie needed (`npm run login:password` does the same from a terminal)
* Automatic session renewal: a login redirect from Overleaf triggers one password login and the request is retried; a session due to expire within twelve hours is renewed before it is used
* `overleaf_create_project`, `overleaf_rename_project`, `overleaf_delete_project` (trash by default, `permanent: true` to delete, both behind `confirm: true`), `overleaf_download_project` (zip to disk) and `overleaf_invite_collaborator`
* `overleaf.sid`, the cookie name Community Edition uses, is recognised as a session cookie

### Removed

* The AI-detection and plagiarism tools (`overleaf_ai_detect`, `overleaf_plagiarism_check`, `overleaf_detectors`), `src/detect/`, the `detect`, `detect:setup` and `detect-live` scripts and their settings (`OVERLEAF_DETECT_*`, `SAPLING_API_KEY`, `GPTZERO_API_KEY`). They scraped third-party sites, which is a terms-of-service risk for a public repository
* The browser login flows (`npm run login`, `login:browser`, `src/auth/login.ts`, `import-browser.ts`, `browsers.ts`), which only served overleaf.com. Password login and `login:paste` remain, and setup now asks for a pasted cookie when no session works
* The `playwright` dependency, which nothing else used

### Changed

* Package renamed to `overleaf-mcp-selfhosted` and marked private: this fork is not published to npm, and the upstream release workflow was removed
* `.github/` moved to the repository root so CI actually runs; the npm publish workflow was dropped
* Error messages point at the password variables before the cookie flow

## [Unreleased]

### Added

* `overleaf_set_session`, which replaces an expired session with a fresh browser cookie from inside Claude, verified against Overleaf before it is saved
* `overleaf_check`, reporting dangling `
ef`, undefined `\cite`, duplicate `\label` and uncited bibliography entries with the file and line of every occurrence
* `limit`, `offset`, `severity`, `kind` and `file` on `overleaf_compile_log`, so a log with hundreds of warnings can be paged and narrowed instead of cut off at 40
* Grouping of log entries by kind and by file before the entries themselves
* Page count on `overleaf_compile` and `overleaf_download_pdf`
* `outline` mode on `overleaf_read_file`, listing sections, labels, captions, floats and inputs with line numbers
* Compile result caching, with every result reporting whether it was recompiled or reused, and a `refresh` flag to force a new compile
* `npm test`, an offline check of the log parser, reference checker and outline builder
* `npm run feature-check`, which asserts the new behaviour end to end in a project it creates for the purpose

### Changed

* `overleaf_download_file` now fetches compilation artifacts such as `output.log`, `output.blg` and `output.chktex`, which are not part of the project file tree
* `overleaf_upload_file` documents that it takes text files as well as binaries, so large documents can be sent from disk instead of retyped as a tool argument
* `overleaf_read_file` returns a structure outline for a file too large to return whole, rather than a truncated prefix
* Expired session errors now name `overleaf_set_session` instead of a command the caller may not be able to run

### Fixed

* LaTeX log entries no longer report `(unknown location)`: TeX's 79 column wrapping is reversed, the `(file` and `)` markers are tracked as a stack, and `on input line N`, `at lines N--M`, `l.N` and `file:line:` are all read
* Overfull and underfull box warnings now carry their line range and overflow amount
* A session refreshed on disk is picked up by a running server instead of being masked by the in memory copy
## [0.2.0]

### Added

* Project selection that persists across restarts, so one choice applies to every later request
* Image reading, returning figures as viewable content rather than a file path
* Full write path: create, overwrite, upload, rename, move, delete, and folder creation
* History tools: recent versions with authors, read a file at a past version, diff two versions, and restore
* Overwrite guard that refuses a write when the file changed on Overleaf since it was last read
* `overleaf_status` for session health, expiry, and current selection
* `overleaf_project_url` for jumping to the project in a browser
* One command setup that can reuse an existing browser login instead of asking for a password
* `mcp-check`, which drives the built server as a real MCP client and asserts 19 behaviours
* `smoke`, which exercises the full write path in a throwaway project
* `recon`, a read only probe of every endpoint used

### Changed

* File tree now comes from the Overleaf socket connection, which is the only source carrying entity ids
* Search fetches documents directly for smaller projects instead of downloading the whole archive
* Large file reads truncate with paging instructions rather than flooding the conversation
* Missing paths suggest the closest real filenames instead of listing everything

### Fixed

* Login detection keyed on a meta tag present on the login page too, which caused anonymous sessions to be saved as if they were valid
* Browser session import reported success without verifying the session actually worked
* `.env` was documented but never loaded
* Setup could fail when the server was already registered with Claude Code

## [0.1.0]

### Added

* Initial MCP server with project listing, file listing, reading, search, and compile
* Browser based authentication with persisted session cookies
