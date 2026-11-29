#!/usr/bin/env bash
# Builds:
#   1. /opt/streaming/afostodata/by-id/<gdriveId>.<ext> -> /mnt/afostodata/<Path>
#   2. /opt/streaming/afostodata/manifest.json (complete recursive catalog with byte sizes)
# Uses rclone OAuth directly so there is no depth cap or HTML pagination truncation.

set -euo pipefail

FOLDER_ID="1wyRbBtsdVaUTrVIKwQ2n1DbQGfr5Mskx"
RCLONE_BIN="${RCLONE_BIN:-/usr/bin/rclone}"
RCLONE_CONF="${RCLONE_CONF:-/home/ubuntu/.config/rclone/rclone.conf}"
MOUNT_ROOT="/mnt/afostodata"
OUT_ROOT="/opt/streaming/afostodata"

TMP_RAW=$(mktemp)
TMP_DIR=$(mktemp -d "${OUT_ROOT}/.tmp-sync.XXXXXX")
trap 'rm -rf "$TMP_RAW" "$TMP_DIR"' EXIT

mkdir -p "$OUT_ROOT" "$TMP_DIR/by-id"

"$RCLONE_BIN" --config "$RCLONE_CONF" lsjson "gdrive:" \
  --drive-root-folder-id "$FOLDER_ID" \
  --recursive \
  --files-only \
  --no-mimetype \
  --no-modtime > "$TMP_RAW"

python3 - "$TMP_RAW" "$TMP_DIR/by-id" "$TMP_DIR/manifest.json" "$MOUNT_ROOT" <<'PY'
import json, os, re, sys

raw_path, by_id_dir, manifest_out, mount_root = sys.argv[1:5]
allowed_re = re.compile(r'\.(mp3|m4b|m4a|wav|ogg|flac|aac|opus|wma|pdf|epub|jpg|jpeg|png|webp|avif)$', re.IGNORECASE)

with open(raw_path, 'r', encoding='utf-8') as f:
    items = json.load(f)

manifest = []
linked = 0
for item in items:
    fid = (item.get('ID') or '').strip()
    rel_path = (item.get('Path') or '').lstrip('/')
    name = (item.get('Name') or os.path.basename(rel_path)).strip()
    size = item.get('Size')
    if not fid or not rel_path or not allowed_re.search(name):
        continue

    ext = os.path.splitext(name)[1].lower()
    target = os.path.join(mount_root, rel_path)
    link_path = os.path.join(by_id_dir, f"{fid}{ext}")
    if not os.path.exists(link_path):
        os.symlink(target, link_path)
        linked += 1

    folder = os.path.dirname(rel_path).replace('\\', '/')
    entry = {
        'id': fid,
        'name': name,
    }
    if isinstance(size, int) and size > 0:
        entry['size'] = str(size)
    if folder:
        entry['folder'] = folder
    manifest.append(entry)

manifest.sort(key=lambda x: (x.get('folder', ''), x['name'].lower()))
with open(manifest_out, 'w', encoding='utf-8') as f:
    json.dump(manifest, f, ensure_ascii=False, separators=(',', ':'))

print(f"Indexed {len(manifest)} media files ({linked} symlinks) for A Fost Odata.")
PY

rm -rf "${OUT_ROOT}/by-id.old"
if [ -d "${OUT_ROOT}/by-id" ]; then
  mv "${OUT_ROOT}/by-id" "${OUT_ROOT}/by-id.old"
fi
mv "$TMP_DIR/by-id" "${OUT_ROOT}/by-id"
mv "$TMP_DIR/manifest.json" "${OUT_ROOT}/manifest.json"
chmod 755 "${OUT_ROOT}" "${OUT_ROOT}/by-id"
chmod 644 "${OUT_ROOT}/manifest.json"
rm -rf "${OUT_ROOT}/by-id.old"
