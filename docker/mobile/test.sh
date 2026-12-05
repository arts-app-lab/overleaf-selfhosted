#!/usr/bin/env bash
#
# Offline check of docker/mobile/apply.sh: injects into a synthetic layout with
# the same head structure as Overleaf's layout-base.pug, then asserts the result
# is tab-indented, injected exactly once, and idempotent. No Docker needed.
#
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
T="$(mktemp -d)"
trap 'rm -rf "$T"' EXIT

mkdir -p "$T/web/public" "$T/web/app/views"
cat > "$T/web/app/views/layout-base.pug" <<'PUG'
doctype html
html
	head
		include ./_metadata.pug

		//- Stylesheet
		link(rel='stylesheet' href=buildCssPath() id='main-stylesheet')
		block css
			each file in entrypointStyles(entrypoint)
				link(rel='stylesheet' href=file)

		block _headLinks

		script(src=buildJsPath('bootstrap.js') nonce=scriptNonce defer)
PUG

OVERLEAF_WEB_DIR="$T/web" bash "$HERE/apply.sh" >/dev/null
OVERLEAF_WEB_DIR="$T/web" bash "$HERE/apply.sh" >/dev/null

layout="$T/web/app/views/layout-base.pug"
fail() { echo "FAIL: $1" >&2; exit 1; }

[ "$(grep -cF '/overleaf-mobile.css' "$layout")" = "1" ] || fail "stylesheet injected more or less than once"
[ "$(grep -cF '/overleaf-mobile.js' "$layout")" = "1" ] || fail "script injected more or less than once"
grep -qF "nonce=scriptNonce" "$layout" || fail "script lost its CSP nonce"

python3 - "$layout" <<'PY'
import sys
lines = open(sys.argv[1], encoding='utf-8').read().splitlines()
idx = next(i for i, l in enumerate(lines) if 'overleaf-mobile.css' in l)
for l in lines[idx - 1:idx + 2]:
    if not l.startswith('\t\t') or l.startswith('\t\t\t'):
        raise SystemExit(f'wrong indentation: {l!r}')
anchor = next(i for i, l in enumerate(lines) if l.strip() == 'block _headLinks')
if idx > anchor:
    raise SystemExit('injected after block _headLinks, stylesheet order would be wrong')
PY

for f in overleaf-mobile.css overleaf-mobile.js manifest.webmanifest olm-sw.js \
         olm-icon-192.png olm-icon-512.png olm-apple-touch-icon.png; do
  [ -s "$T/web/public/$f" ] || fail "$f not installed"
done

# The layer must not leak into desktop: every layout rule sits in a max-width query
python3 - "$HERE/overleaf-mobile.css" <<'PY'
import sys
css = open(sys.argv[1], encoding='utf-8').read()
if css.count('{') != css.count('}'):
    raise SystemExit('unbalanced braces in overleaf-mobile.css')
depth, buf, outside = 0, '', []
for ch in css:
    if ch == '{':
        depth += 1
        sel = buf.strip().splitlines()[-1] if buf.strip() else ''
        if depth == 1 and sel and not sel.startswith('@media') and '.olm-' not in sel and not sel.startswith('html.olm'):
            outside.append(sel)
        buf = ''
    elif ch == '}':
        depth -= 1
        buf = ''
    else:
        buf += ch
if outside:
    raise SystemExit(f'layout rules outside a media query: {outside}')
PY

echo "ok: apply.sh injects once, tab-indented, before block _headLinks, idempotent; CSS scoped to max-width"
