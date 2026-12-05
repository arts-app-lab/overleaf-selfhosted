# Overleaf Community Edition plus a usable TeX Live.
#
# The upstream image ships TeX Live's minimal scheme (about 150 packages), which
# compiles a blank article and nothing else. This layer installs more on top so
# real documents compile. Packages installed here survive `docker compose down`,
# image pulls and host reboots; packages installed by hand with tlmgr inside a
# running container do not.
#
# Build arguments (all optional, set them in the root .env):
#   OVERLEAF_IMAGE    base image, pinned by default
#   TEXLIVE_VARIANT   lean (default) or full: the package list in texlive/<variant>.txt
#   TEXLIVE_PACKAGES  space separated tlmgr packages or collections added to the variant
#   TEXLIVE_SCHEME    e.g. scheme-full; when set it is installed instead of all of the above
# OVERLEAF_VERSION: the repo's single source of truth for the Overleaf release
# (setup copies it to .env, image.yml tags with it, `bun run upgrade` moves installs).
ARG OVERLEAF_VERSION=6.3.0
ARG OVERLEAF_IMAGE=sharelatex/sharelatex:${OVERLEAF_VERSION}
FROM ${OVERLEAF_IMAGE}

SHELL ["/bin/bash", "-o", "pipefail", "-c"]

ARG TEXLIVE_VARIANT=lean
ARG TEXLIVE_PACKAGES=""
ARG TEXLIVE_SCHEME=""
ARG TEXLIVE_REPOSITORY="https://mirror.ctan.org/systems/texlive/tlnet"

COPY texlive/ /tmp/texlive/

RUN set -eux; \
    list="/tmp/texlive/${TEXLIVE_VARIANT}.txt"; \
    test -f "${list}" || { echo "TEXLIVE_VARIANT must be lean or full" >&2; exit 1; }; \
    tlmgr option repository "${TEXLIVE_REPOSITORY}"; \
    tlmgr update --self || true; \
    if [ -n "${TEXLIVE_SCHEME}" ]; then \
      tlmgr install ${TEXLIVE_SCHEME}; \
    else \
      sed 's/#.*//' "${list}" | xargs tlmgr install ${TEXLIVE_PACKAGES}; \
    fi; \
    tlmgr path add || true; \
    rm -rf /usr/local/texlive/*/tlpkg/backups/* /tmp/* ; \
    tlmgr info --list --only-installed --data name | wc -l

# Mobile layer: responsive CSS, soft-keyboard/touch shim, PWA shell.
# Every layout rule is scoped to @media (max-width: 768px), so the desktop UI is
# unchanged. apply.sh is idempotent, validates the patched pug with this image's
# own pug, and fails the build instead of shipping a blank page.
COPY mobile/ /opt/overleaf-mobile/
RUN bash /opt/overleaf-mobile/apply.sh
