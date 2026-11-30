#!/usr/bin/env bash
# Encrypted daily backup of critical Oracle VM state:
#   - rclone.conf (including afostodata-crypt keys & Drive OAuth)
#   - /opt/streaming/afostodata/manifest.json (preserves all by-id mappings)
#   - Jellyfin SQLite databases (atomic hot-snapshot via Python sqlite3, zero downtime) & XML configs
#   - Caddyfile, docker-compose.yml, /etc/default/afostodata, custom scripts & systemd units
#
# Config: /etc/default/infra-backup (chmod 600)

set -euo pipefail

ENV_FILE="${ENV_FILE:-/etc/default/infra-backup}"
if [ -f "$ENV_FILE" ]; then
  set -a
  # shellcheck disable=SC1090
  source "$ENV_FILE"
  set +a
fi

RCLONE_CONF="${RCLONE_CONF:-/home/ubuntu/.config/rclone/rclone.conf}"
BACKUP_REMOTES="${BACKUP_REMOTES:-}"
BACKUP_PASSPHRASE="${BACKUP_PASSPHRASE:-}"
RETENTION_DAYS="${RETENTION_DAYS:-14}"
DISCORD_WEBHOOK_URL="${DISCORD_WEBHOOK_URL:-}"
NOTIFY_ON_SUCCESS="${NOTIFY_ON_SUCCESS:-1}"
HOSTNAME_LABEL="${HOSTNAME_LABEL:-$(hostname)}"

if [ -z "$BACKUP_REMOTES" ]; then
  echo "ERROR: BACKUP_REMOTES is not configured in $ENV_FILE" >&2
  exit 1
fi
if [ -z "$BACKUP_PASSPHRASE" ]; then
  echo "ERROR: BACKUP_PASSPHRASE is not configured in $ENV_FILE" >&2
  exit 1
fi
if [ ! -f "$RCLONE_CONF" ]; then
  echo "ERROR: rclone config not found at $RCLONE_CONF" >&2
  exit 1
fi

STAGE_DIR=$(mktemp -d /tmp/infra-backup.XXXXXX)
chmod 700 "$STAGE_DIR"
STAMP=$(date -u +%Y%m%d-%H%M%SZ)
ARCHIVE_NAME="backup-${HOSTNAME_LABEL}-${STAMP}.tar.gz.enc"
ARCHIVE_PATH="${STAGE_DIR}/${ARCHIVE_NAME}"
PAYLOAD_DIR="${STAGE_DIR}/payload"
mkdir -p "$PAYLOAD_DIR"

send_discord() {
  local level="$1"
  local title="$2"
  local message="$3"
  [ -n "$DISCORD_WEBHOOK_URL" ] || return 0
  python3 - "$DISCORD_WEBHOOK_URL" "$level" "$title" "$message" "$HOSTNAME_LABEL" <<'PY' || true
import datetime, json, sys, urllib.request

url, level, title, msg, host = sys.argv[1:6]
color = {"ok": 3066993, "warn": 15105570, "err": 15158332}.get(level, 3447003)
payload = {
    "embeds": [{
        "title": title,
        "description": msg[:3900],
        "color": color,
        "footer": {"text": f"{host} • UTC"},
        "timestamp": datetime.datetime.now(datetime.timezone.utc).isoformat(),
    }]
}
req = urllib.request.Request(
    url,
    data=json.dumps(payload).encode("utf-8"),
    headers={
        "Content-Type": "application/json",
        "User-Agent": "QualiadeptBackup/1.0",
    },
    method="POST",
)
with urllib.request.urlopen(req, timeout=15) as resp:
    resp.read()
PY
}

cleanup() {
  rm -rf "$STAGE_DIR"
}
on_error() {
  local line="$1"
  send_discord "err" "❌ Backup eșuat pe ${HOSTNAME_LABEL}" "Scriptul `backup-infra.sh` s-a oprit cu eroare la linia ${line}."
}
trap cleanup EXIT
trap 'on_error $LINENO' ERR

copy_if_exists() {
  local src="$1"
  local rel="${src#/}"
  if [ -f "$src" ]; then
    mkdir -p "$(dirname "${PAYLOAD_DIR}/${rel}")"
    cp -p "$src" "${PAYLOAD_DIR}/${rel}"
  fi
}

echo "==> 1. Collecting core configs & rclone keys..."
copy_if_exists "$RCLONE_CONF"
copy_if_exists "/etc/default/afostodata"
copy_if_exists "/opt/streaming/docker-compose.yml"
copy_if_exists "/opt/streaming/Caddyfile"
copy_if_exists "/opt/streaming/afostodata/manifest.json"
copy_if_exists "/etc/cron.d/jellyfin-watchdog"

for unit in /etc/systemd/system/rclone-*.service /etc/systemd/system/afostodata-* /etc/systemd/system/infra-* /etc/systemd/system/vm-health-monitor.*; do
  if [ -f "$unit" ]; then
    copy_if_exists "$unit"
  fi
done
for script in /usr/local/bin/*.sh; do
  if [ -f "$script" ]; then
    copy_if_exists "$script"
  fi
done

echo "==> 2. Taking atomic hot snapshots of Jellyfin SQLite databases & XML configs..."
JF_DATA_SRC="/opt/streaming/jellyfin/config/data"
JF_CONF_SRC="/opt/streaming/jellyfin/config/config"
DB_COUNT=0
if [ -d "$JF_DATA_SRC" ]; then
  mkdir -p "${PAYLOAD_DIR}/opt/streaming/jellyfin/config/data"
  DB_COUNT=$(python3 - "$JF_DATA_SRC" "${PAYLOAD_DIR}/opt/streaming/jellyfin/config/data" <<'PY'
import glob, os, shutil, sqlite3, sys

src_dir, dst_dir = sys.argv[1:3]
count = 0
for db_path in sorted(glob.glob(os.path.join(src_dir, "*.db"))):
    name = os.path.basename(db_path)
    dst_path = os.path.join(dst_dir, name)
    src_conn = sqlite3.connect(f"file:{db_path}?mode=ro", uri=True, timeout=30.0)
    dst_conn = sqlite3.connect(dst_path)
    try:
        src_conn.backup(dst_conn)
    finally:
        dst_conn.close()
        src_conn.close()
    count += 1

for name in ("device.txt",):
    p = os.path.join(src_dir, name)
    if os.path.isfile(p):
        shutil.copy2(p, os.path.join(dst_dir, name))

print(count)
PY
)
fi

if [ -d "$JF_CONF_SRC" ]; then
  mkdir -p "${PAYLOAD_DIR}/opt/streaming/jellyfin/config/config"
  find "$JF_CONF_SRC" -maxdepth 2 -type f \( -name '*.xml' -o -name '*.json' \) \
    -exec cp -p --parents {} "$PAYLOAD_DIR/" \; 2>/dev/null || true
fi

if [ -d "/opt/streaming/jellyfin/config/plugins/configurations" ]; then
  find "/opt/streaming/jellyfin/config/plugins/configurations" -maxdepth 2 -type f \( -name '*.xml' -o -name '*.json' \) \
    -exec cp -p --parents {} "$PAYLOAD_DIR/" \; 2>/dev/null || true
fi

echo "==> 3. Creating AES-256-CBC encrypted archive..."
export BACKUP_PASSPHRASE
tar -C "$PAYLOAD_DIR" -czf - . | \
  openssl enc -aes-256-cbc -pbkdf2 -iter 100000 -salt -pass env:BACKUP_PASSPHRASE -out "$ARCHIVE_PATH"

SIZE_BYTES=$(wc -c < "$ARCHIVE_PATH")
if [ "${SIZE_BYTES:-0}" -lt 1024 ]; then
  echo "ERROR: Encrypted archive looks too small (${SIZE_BYTES} bytes)." >&2
  exit 1
fi
SIZE_HUMAN=$(numfmt --to=iec-i --suffix=B "$SIZE_BYTES" 2>/dev/null || echo "${SIZE_BYTES} B")
echo "    Created ${ARCHIVE_NAME} (${SIZE_HUMAN}, ${DB_COUNT} Jellyfin DBs)"

echo "==> 4. Uploading to configured remote(s) & pruning backups > ${RETENTION_DAYS}d..."
UPLOADED_LIST=""
IFS=', ' read -r -a REMOTE_ARRAY <<< "$BACKUP_REMOTES"
for remote in "${REMOTE_ARRAY[@]}"; do
  [ -n "$remote" ] || continue
  target="${remote%/}/${ARCHIVE_NAME}"
  echo "    -> $target"
  rclone --config "$RCLONE_CONF" copyto "$ARCHIVE_PATH" "$target" --retries 3 --low-level-retries 5
  rclone --config "$RCLONE_CONF" delete "${remote%/}" \
    --min-age "${RETENTION_DAYS}d" \
    --include "backup-${HOSTNAME_LABEL}-*.tar.gz.enc" || true
  UPLOADED_LIST="${UPLOADED_LIST}\n• \`${target}\`"
done

echo "==> 5. Backup completed successfully!"
if [ "$NOTIFY_ON_SUCCESS" = "1" ]; then
  send_discord "ok" "✅ Backup zilnic complet (${SIZE_HUMAN})" "Arhivă criptată AES-256 urcată cu succes (chei `rclone.conf`, `manifest.json`, `${DB_COUNT}` baze Jellyfin, configs).${UPLOADED_LIST}"
fi
