#!/usr/bin/env bash
# Runs inside the `backup` compose service. Commands:
#   schedule      back up now, then every $BACKUP_INTERVAL (default 6h)
#   once          one backup, then exit (bun run backup:now)
#   list          backups on BACKUP_RCLONE_REMOTE
#   fetch <stamp> download a remote backup into the local backup directory
# Layout: /backups/<stamp>/{mongo.archive.gz,sharelatex-data.tgz,env}
# The env copy (it holds secrets) stays local; it is never uploaded.
set -euo pipefail

OUT=/backups
INTERVAL=${BACKUP_INTERVAL:-6h}
KEEP=${BACKUP_KEEP:-14}
REMOTE=${BACKUP_RCLONE_REMOTE:-}
MONGO_URI=${BACKUP_MONGO_URI:-mongodb://mongo/sharelatex}
export RCLONE_CONFIG=${RCLONE_CONFIG:-/config/rclone.conf}

log() { echo "[backup $(date -u +%FT%TZ)] $*"; }

# Keep the newest $KEEP backups (directories named by timestamp) in a listing.
prune_list() { grep -E '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{6}Z/?$' | sort | head -n "-$KEEP"; }

backup_once() {
  exec 9>"$OUT/.lock"
  flock 9
  local stamp tmp owner
  stamp=$(date -u +%Y-%m-%dT%H%M%SZ)
  # A backup that just finished under the lock (e.g. the scheduled one) can share
  # this second; mv into its directory would nest instead of writing a new one.
  while [ -e "$OUT/$stamp" ]; do
    sleep 1
    stamp=$(date -u +%Y-%m-%dT%H%M%SZ)
  done
  tmp="$OUT/.partial-$stamp"
  rm -rf "$OUT"/.partial-*
  mkdir -p "$tmp"
  log "dumping mongo"
  mongodump --quiet --uri "$MONGO_URI" --archive="$tmp/mongo.archive.gz" --gzip
  log "archiving overleaf data"
  tar czf "$tmp/sharelatex-data.tgz" -C /data/overleaf .
  if [ -f /config/env ]; then install -m 600 /config/env "$tmp/env"; fi
  # Files belong to whoever owns the backup directory on the host, not root.
  owner=$(stat -c %u:%g "$OUT")
  chown -R "$owner" "$tmp"
  mv "$tmp" "$OUT/$stamp"
  log "wrote $stamp ($(du -sh "$OUT/$stamp" | cut -f1))"

  find "$OUT" -mindepth 1 -maxdepth 1 -type d -printf '%f\n' | prune_list | while read -r old; do
    log "pruning $old"
    rm -rf "${OUT:?}/$old"
  done

  if [ -n "$REMOTE" ]; then
    log "uploading to $REMOTE/$stamp (env excluded)"
    rclone copy --exclude env "$OUT/$stamp" "$REMOTE/$stamp"
    rclone lsf --dirs-only "$REMOTE" | prune_list | while read -r old; do
      log "pruning remote ${old%/}"
      rclone purge "$REMOTE/${old%/}"
    done
  fi
  flock -u 9
}

case "${1:-schedule}" in
  schedule)
    log "every $INTERVAL, keeping $KEEP${REMOTE:+, uploading to $REMOTE}"
    while true; do
      # Separate process so `set -e` applies (it is ignored on the left of ||).
      "$0" once || log "backup FAILED (will retry in $INTERVAL)"
      sleep "$INTERVAL"
    done
    ;;
  once) backup_once ;;
  list)
    [ -n "$REMOTE" ] || { echo "BACKUP_RCLONE_REMOTE is not set" >&2; exit 1; }
    rclone lsf --dirs-only "$REMOTE" | grep -E '^[0-9]{4}-' | sort -r | sed 's#/$##; s#^#  #' || true
    ;;
  fetch)
    [ -n "$REMOTE" ] || { echo "BACKUP_RCLONE_REMOTE is not set" >&2; exit 1; }
    [ -n "${2:-}" ] || { echo "usage: fetch <stamp>" >&2; exit 1; }
    rclone copy "$REMOTE/$2" "$OUT/$2"
    chown -R "$(stat -c %u:%g "$OUT")" "$OUT/$2"
    log "fetched $2"
    ;;
  *) echo "usage: overleaf-backup schedule|once|list|fetch <stamp>" >&2; exit 2 ;;
esac
