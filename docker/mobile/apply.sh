#!/usr/bin/env bash
#
# Copy the mobile layer into the Overleaf web service and patch the layout
# that every page extends. Runs inside the image at build time (see
# docker/Dockerfile) and is safe to run twice.
#
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
WEB="${OVERLEAF_WEB_DIR:-/overleaf/services/web}"
LAYOUT="$WEB/app/views/layout-base.pug"
MARKER="/overleaf-mobile.css"

if [ ! -d "$WEB/public" ]; then
  echo "apply.sh: no web public dir at $WEB/public" >&2
  exit 1
fi

if [ ! -f "$LAYOUT" ]; then
  echo "apply.sh: no layout at $LAYOUT (Overleaf layout moved?)" >&2
  exit 1
fi

install -m 0644 "$HERE/overleaf-mobile.css" "$WEB/public/overleaf-mobile.css"
install -m 0644 "$HERE/overleaf-mobile.js"  "$WEB/public/overleaf-mobile.js"

# Static assets are served with a long max-age, so the URL carries the
# content hash: a phone can never keep running an old version of the layer.
CSS_V="$(sha256sum "$HERE/overleaf-mobile.css" | cut -c1-12)"
JS_V="$(sha256sum "$HERE/overleaf-mobile.js" | cut -c1-12)"
install -m 0644 "$HERE/manifest.webmanifest" "$WEB/public/manifest.webmanifest"
install -m 0644 "$HERE/sw.js"               "$WEB/public/olm-sw.js"
install -m 0644 "$HERE/icons/icon-192.png"  "$WEB/public/olm-icon-192.png"
install -m 0644 "$HERE/icons/icon-512.png"  "$WEB/public/olm-icon-512.png"
install -m 0644 "$HERE/icons/apple-touch-icon-180.png" "$WEB/public/olm-apple-touch-icon.png"

if grep -qF "$MARKER" "$LAYOUT"; then
  echo "apply.sh: layout already patched, assets refreshed"
  exit 0
fi

block="$(mktemp)"
trap 'rm -f "$block"' EXIT

# Tabs, not spaces: layout-base.pug is tab-indented and pug is indentation
# sensitive. The nonce matters: the instance sends
#   script-src 'nonce-...' 'strict-dynamic'
# so a plain <script src> would be blocked.
printf '%s\n' \
  "		//- overleaf-mobile: responsive layer, touch shim, PWA shell" \
  "		meta(name='theme-color' content='#138a07')" \
  "		meta(name='mobile-web-app-capable' content='yes')" \
  "		link(rel='manifest' href='/manifest.webmanifest')" \
  "		link(rel='apple-touch-icon' href='/olm-apple-touch-icon.png')" \
  "		link(rel='stylesheet' href='$MARKER?v=' + '$CSS_V')" \
  "		script(src='/overleaf-mobile.js?v=$JS_V' nonce=scriptNonce defer)" \
  > "$block"

# Insert immediately before `block _headLinks`, i.e. after the main
# stylesheet and the per-entrypoint styles, so our rules win on order.
awk '
  NR == FNR { block = block $0 "\n"; next }
  !done && /^[ 	]*block _headLinks[ 	]*$/ { printf "%s", block; done = 1 }
  { print }
' "$block" "$LAYOUT" > "$LAYOUT.new"

if [ "$(grep -cF "$MARKER" "$LAYOUT.new" || true)" != "1" ]; then
  echo "apply.sh: injection anchor 'block _headLinks' not found; refusing to patch" >&2
  rm -f "$LAYOUT.new"
  exit 1
fi

cp "$LAYOUT" "$LAYOUT.pre-mobile"
mv "$LAYOUT.new" "$LAYOUT"

# Validate with the image's own pug: a bad patch would otherwise fail at
# render time as a blank page for every user.
if [ -d "$WEB/node_modules/pug" ] && command -v node >/dev/null 2>&1; then
  if ! node -e "require('$WEB/node_modules/pug').compileFile('$LAYOUT', { basedir: '$WEB/app/views' })"; then
    echo "apply.sh: patched layout does not compile, restoring" >&2
    mv "$LAYOUT.pre-mobile" "$LAYOUT"
    exit 1
  fi
  echo "apply.sh: patched layout compiles"
fi

echo "apply.sh: mobile layer installed and layout patched"
