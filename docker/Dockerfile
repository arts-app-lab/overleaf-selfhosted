# Overleaf Community Edition plus a usable TeX Live.
#
# The upstream image ships TeX Live's minimal scheme (about 150 packages), which
# compiles a blank article and nothing else. This layer installs a set of TeX Live
# collections on top so real documents compile. Packages installed here survive
# `docker compose down`, image pulls and host reboots; packages installed by hand
# with tlmgr inside a running container do not.
#
# Build arguments (all optional, set them in the root .env):
#   OVERLEAF_IMAGE    base image, pinned by default
#   TEXLIVE_PACKAGES  space separated tlmgr packages or collections to install
#   TEXLIVE_SCHEME    e.g. scheme-full; when set it is installed instead of TEXLIVE_PACKAGES
ARG OVERLEAF_IMAGE=sharelatex/sharelatex:6.3.0
FROM ${OVERLEAF_IMAGE}

SHELL ["/bin/bash", "-o", "pipefail", "-c"]

ARG TEXLIVE_PACKAGES=""
ARG TEXLIVE_SCHEME=""
ARG TEXLIVE_REPOSITORY="https://mirror.ctan.org/systems/texlive/tlnet"

# Collections cover what papers, theses and slides usually need: tikz/pgf,
# biblatex and biber, siunitx, booktabs, cleveref, listings, fonts, publisher
# classes (IEEEtran, acmart, elsarticle, ...), beamer, and English hyphenation.
RUN set -eux; \
    DEFAULT_PACKAGES="collection-latexrecommended collection-latexextra \
      collection-fontsrecommended collection-bibtexextra collection-mathscience \
      collection-pictures collection-publishers collection-langenglish"; \
    tlmgr option repository "${TEXLIVE_REPOSITORY}"; \
    tlmgr update --self || true; \
    if [ -n "${TEXLIVE_SCHEME}" ]; then \
      tlmgr install ${TEXLIVE_SCHEME}; \
    else \
      tlmgr install ${TEXLIVE_PACKAGES:-${DEFAULT_PACKAGES}}; \
    fi; \
    tlmgr path add || true; \
    rm -rf /usr/local/texlive/*/tlpkg/backups/* /tmp/* ; \
    tlmgr info --list --only-installed --data name | wc -l
