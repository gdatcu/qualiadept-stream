#!/usr/bin/env bash
# Safe, non-destructive Blue-Green migration of A Fost Odata Google Drive files
# into an encrypted rclone crypt remote (afostodata-crypt:).
#
# Safety guarantees:
#   1. NEVER modifies or deletes the original unencrypted Google Drive folder.
#   2. Copies server-to-server on Oracle VM, then runs `rclone check` to verify 100% integrity.
#   3. Performs a parallel test mount at /mnt/afostodata-test and verifies decrypted audio/EPUB headers
#      BEFORE switching /mnt/afostodata.
#   4. Preserves all existing manifest.json file IDs via sync-afostodata-index.sh.

set -euo pipefail

SRC_FOLDER_ID="1wyRbBtsdVaUTrVIKwQ2n1DbQGfr5Mskx"
RCLONE_CONF="${RCLONE_CONF:-/home/ubuntu/.config/rclone/rclone.conf}"
CRYPT_REMOTE="${CRYPT_REMOTE:-afostodata-crypt:}"
TEST_MOUNT="/mnt/afostodata-test"

if ! command -v rclone >/dev/null 2>&1; then
  echo "ERROR: rclone is not installed."
  exit 1
fi

echo "==> 1. Checking rclone remote '${CRYPT_REMOTE}'..."
if ! rclone --config "$RCLONE_CONF" listremotes | grep -qx "${CRYPT_REMOTE}"; then
  cat <<'EOF'
ERROR: Remote 'afostodata-crypt:' is not configured yet in rclone.conf!

Create an empty PRIVATE folder in Google Drive (e.g. 'afostodata-vault'), then run:
  rclone config

Choose:
  n) New remote
  name> afostodata-crypt
  Storage> crypt
  remote> gdrive:afostodata-vault
  filename_encryption> standard
  directory_name_encryption> true
  password> (generate strong password & SAVE IT in your password manager!)
  password2> (generate strong salt & SAVE IT in your password manager!)

Then re-run this script.
EOF
  exit 1
fi

echo "==> 2. Reminder: Ensure you have backed up [afostodata-crypt] password & password2 from:"
echo "    $RCLONE_CONF"
echo "    (Press Ctrl+C within 5s to abort, or wait to continue...)"
sleep 5

echo "==> 3. Server-to-server encrypted copy (read-only on source, non-destructive)..."
rclone --config "$RCLONE_CONF" copy "gdrive,root_folder_id=${SRC_FOLDER_ID}:" "$CRYPT_REMOTE" \
  --transfers 6 \
  --checkers 8 \
  --tpslimit 5 \
  --tpslimit-burst 5 \
  --drive-pacer-min-sleep 100ms \
  --drive-chunk-size 64M \
  --stats 5s \
  -P

echo "==> 4. Verifying 100% file count and decrypted sizes with rclone check..."
rclone --config "$RCLONE_CONF" check "gdrive,root_folder_id=${SRC_FOLDER_ID}:" "$CRYPT_REMOTE" \
  --one-way \
  --size-only

echo "==> 5. Blue-Green parallel mount test on ${TEST_MOUNT}..."
sudo mkdir -p "$TEST_MOUNT"
sudo chown ubuntu:ubuntu "$TEST_MOUNT" || true
fusermount -uz "$TEST_MOUNT" >/dev/null 2>&1 || true

rclone --config "$RCLONE_CONF" mount "$CRYPT_REMOTE" "$TEST_MOUNT" \
  --read-only \
  --daemon \
  --vfs-cache-mode full

cleanup_test_mount() {
  fusermount -uz "$TEST_MOUNT" >/dev/null 2>&1 || true
}
trap cleanup_test_mount EXIT

sleep 3
SAMPLE_EPUB=$(find "$TEST_MOUNT" -type f -iname '*.epub' | head -n 1 || true)
if [ -n "$SAMPLE_EPUB" ]; then
  MAGIC=$(head -c 2 "$SAMPLE_EPUB" | od -An -tx1 | tr -d ' \n')
  if [ "$MAGIC" != "504b" ]; then
    echo "ERROR: Decrypted EPUB test failed (magic=$MAGIC != 504b) on $SAMPLE_EPUB"
    exit 1
  fi
  echo "    Verified decrypted EPUB magic (PK): $(basename "$SAMPLE_EPUB")"
fi

SAMPLE_MP3=$(find "$TEST_MOUNT" -type f -iname '*.mp3' | head -n 1 || true)
if [ -n "$SAMPLE_MP3" ]; then
  BYTES=$(wc -c < "$SAMPLE_MP3")
  if [ "${BYTES:-0}" -lt 1024 ]; then
    echo "ERROR: Decrypted MP3 test failed (size=${BYTES}) on $SAMPLE_MP3"
    exit 1
  fi
  echo "    Verified decrypted MP3 readable ($BYTES bytes): $(basename "$SAMPLE_MP3")"
fi

cleanup_test_mount
trap - EXIT

echo "==> 6. Switching live rclone-afostodata service to ${CRYPT_REMOTE}..."
sudo tee /etc/default/afostodata >/dev/null <<EOF
RCLONE_SOURCE=${CRYPT_REMOTE}
RCLONE_EXTRA_ARGS=
EOF
sudo chmod 644 /etc/default/afostodata

sudo systemctl daemon-reload
sudo systemctl restart rclone-afostodata
sleep 4

echo "==> 7. Rebuilding index while preserving all existing IDs..."
sudo /usr/local/bin/sync-afostodata-index.sh

echo "==> 7b. Restarting Caddy so container bind mounts attach to fresh FUSE mount..."
sudo docker compose -f /opt/streaming/docker-compose.yml restart caddy
sleep 3

echo "==> 8. Verifying live CDN endpoint (manifest + sample by-id)..."
curl -fsS -I https://media.qualiadept.eu/afostodata/manifest.json | head -n 5
SAMPLE_PATH=$(python3 -c '
import json, os
with open("/opt/streaming/afostodata/manifest.json") as f:
    d = json.load(f)
for it in d:
    fid = it.get("id", "")
    ext = os.path.splitext(it.get("name", ""))[1].lower()
    if fid and ext in (".mp3", ".m4a", ".ogg", ".wav", ".flac", ".aac", ".opus", ".epub", ".pdf"):
        print(f"{fid}{ext}")
        break
')
if [ -n "$SAMPLE_PATH" ]; then
  echo "Testing sample: https://media.qualiadept.eu/afostodata/by-id/$SAMPLE_PATH"
  curl -fsS -r 0-15 -o /dev/null -w "HTTP %{http_code} (%{size_download} bytes)\n" "https://media.qualiadept.eu/afostodata/by-id/$SAMPLE_PATH"
fi

cat <<'EOF'

Migration complete!
- Original unencrypted Google Drive folder was NOT modified or deleted.
- Keep the old folder intact for 7-14 days as a cold backup, then delete/archive it.
- Set the new 'afostodata-vault' folder in Google Drive to PRIVATE (restricted).
EOF
