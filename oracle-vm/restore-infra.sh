#!/usr/bin/env bash
# Decrypts and extracts a backup-*.tar.gz.enc archive created by backup-infra.sh.
# Usage:
#   BACKUP_PASSPHRASE='...' bash restore-infra.sh /path/to/backup-....tar.gz.enc ./restore-dir

set -euo pipefail

ARCHIVE="${1:-}"
OUT_DIR="${2:-./restore-preview}"

if [ -z "$ARCHIVE" ] || [ ! -f "$ARCHIVE" ]; then
  echo "Usage: BACKUP_PASSPHRASE='...' $0 <backup.tar.gz.enc> [output_dir]" >&2
  exit 1
fi

if [ -z "${BACKUP_PASSPHRASE:-}" ]; then
  read -rsp "Enter BACKUP_PASSPHRASE: " BACKUP_PASSPHRASE
  echo
  export BACKUP_PASSPHRASE
fi

mkdir -p "$OUT_DIR"
openssl enc -d -aes-256-cbc -pbkdf2 -iter 100000 -pass env:BACKUP_PASSPHRASE -in "$ARCHIVE" | \
  tar -xzf - -C "$OUT_DIR"

echo "Decrypted archive extracted cleanly into: $OUT_DIR"
ls -la "$OUT_DIR"
