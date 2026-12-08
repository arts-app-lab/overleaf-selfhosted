# Scheduled backups: mongodump/mongorestore from the same mongo image the stack
# already runs (no extra download), plus the static rclone binary for offsite copies.
FROM rclone/rclone:1.76.0 AS rclone

FROM mongo:8.3
COPY --from=rclone /usr/local/bin/rclone /usr/local/bin/rclone
COPY backup.sh /usr/local/bin/overleaf-backup
ENTRYPOINT ["/usr/local/bin/overleaf-backup"]
CMD ["schedule"]
