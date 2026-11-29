#!/usr/bin/env bash
# Builds:
#   1. /opt/streaming/afostodata/by-id/<gdriveId>.<ext> -> /mnt/afostodata/<Path>
#   2. /opt/streaming/afostodata/manifest.json (complete recursive catalog with byte sizes)
# Uses rclone OAuth directly so there is no depth cap or HTML pagination truncation.

set -euo pipefail

FOLDER_ID="1wyRbBtsdVaUTrVIKwQ2n1DbQGfr5Mskx"
RCLONE_BIN="${RCLONE_BIN:-/usr/bin/rclone}"
RCLONE_CONF="${RCLONE_CONF:-/home/ubuntu/.config/rclone/rclone.conf}"
RCLONE_SOURCE="${RCLONE_SOURCE:-gdrive:}"
MOUNT_ROOT="/mnt/afostodata"
OUT_ROOT="/opt/streaming/afostodata"

if [ -f /etc/default/afostodata ]; then
  # shellcheck disable=SC1091
  set -a
  source /etc/default/afostodata
  set +a
fi

TMP_RAW=$(mktemp)
TMP_DIR=$(mktemp -d "${OUT_ROOT}/.tmp-sync.XXXXXX")
trap 'rm -rf "$TMP_RAW" "$TMP_DIR"' EXIT

mkdir -p "$OUT_ROOT" "$TMP_DIR/by-id"

LSJSON_ARGS=(
  --config "$RCLONE_CONF"
  lsjson "$RCLONE_SOURCE"
  --recursive
  --files-only
  --no-mimetype
  --no-modtime
)
if [[ "$RCLONE_SOURCE" == "gdrive:"* ]]; then
  LSJSON_ARGS+=(--drive-root-folder-id "$FOLDER_ID")
fi

"$RCLONE_BIN" "${LSJSON_ARGS[@]}" > "$TMP_RAW"

python3 - "$TMP_RAW" "$TMP_DIR/by-id" "$TMP_DIR/manifest.json" "$MOUNT_ROOT" "${OUT_ROOT}/manifest.json" <<'PY'
import hashlib, json, os, re, sys

raw_path, by_id_dir, manifest_out, mount_root, prev_manifest_path = sys.argv[1:6]
allowed_re = re.compile(r'\.(mp3|m4b|m4a|wav|ogg|flac|aac|opus|wma|pdf|epub|jpg|jpeg|png|webp|avif)$', re.IGNORECASE)

prev_by_path = {}
prev_by_name_counts = {}
prev_by_name = {}
if os.path.isfile(prev_manifest_path):
    try:
        with open(prev_manifest_path, 'r', encoding='utf-8') as pf:
            prev_items = json.load(pf)
        for p in prev_items:
            pid = (p.get('id') or '').strip()
            pname = (p.get('name') or '').strip()
            pfolder = (p.get('folder') or '').strip('/')
            if not pid or not pname:
                continue
            prev_by_path[(pfolder, pname)] = pid
            prev_by_name_counts[pname] = prev_by_name_counts.get(pname, 0) + 1
            prev_by_name[pname] = pid
    except Exception:
        pass

with open(raw_path, 'r', encoding='utf-8') as f:
    items = json.load(f)

manifest = []
linked = 0
preserved = 0
used_ids = set()

for item in items:
    raw_fid = (item.get('ID') or '').strip()
    rel_path = (item.get('Path') or '').lstrip('/')
    name = (item.get('Name') or os.path.basename(rel_path)).strip()
    size = item.get('Size')
    if not rel_path or not allowed_re.search(name):
        continue

    folder = os.path.dirname(rel_path).replace('\\', '/').strip('/')

    # Preserve previously published IDs when migrating to rclone crypt so client caches,
    # offline IndexedDB chapters, and media_meta remain 100% intact.
    fid = prev_by_path.get((folder, name), '')
    if not fid and prev_by_name_counts.get(name, 0) == 1:
        fid = prev_by_name.get(name, '')
    if fid and fid in used_ids:
        fid = ''
    if not fid:
        fid = raw_fid
    if not fid or fid in used_ids:
        fid = 'c_' + hashlib.sha256(rel_path.encode('utf-8')).hexdigest()[:24]
    else:
        if fid == prev_by_path.get((folder, name), '') or (prev_by_name_counts.get(name, 0) == 1 and fid == prev_by_name.get(name, '')):
            preserved += 1

    used_ids.add(fid)

    ext = os.path.splitext(name)[1].lower()
    target = os.path.join(mount_root, rel_path)
    link_path = os.path.join(by_id_dir, f"{fid}{ext}")
    if not os.path.exists(link_path):
        os.symlink(target, link_path)
        linked += 1

    if (not isinstance(size, int) or size <= 0) and os.path.isfile(target):
        try:
            size = os.path.getsize(target)
        except OSError:
            pass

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

print(f"Indexed {len(manifest)} media files ({linked} symlinks, {preserved} preserved IDs) from {os.environ.get('RCLONE_SOURCE', 'gdrive:')}.")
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
