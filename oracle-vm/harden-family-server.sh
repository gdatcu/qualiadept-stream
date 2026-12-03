#!/usr/bin/env bash
# Hardens the Oracle Cloud Always Free ARM64 VM (qualiadept-media) for 10-15 family members.
# Prevents disk-full HTTP 500s, zombie FFmpeg pileups, unbounded Docker logs, and silent stalls.
#
# Run once via SSH on qualiadept-media:
#   curl -fsSL https://raw.githubusercontent.com/gdatcu/qualiadept-stream/main/oracle-vm/harden-family-server.sh | bash

set -euo pipefail

echo "==> 1. Current disk & memory usage"
df -h /
free -h

echo "==> 2. Installing safe container-aware 2-minute watchdog FIRST (stops any legacy port-8096 restart loop)"
sudo rm -f /etc/cron.d/jellyfin-watchdog
sudo tee /usr/local/bin/jellyfin-watchdog.sh >/dev/null <<'EOF'
#!/usr/bin/env bash
set -euo pipefail

# 1. Restart Jellyfin ONLY if the container is stopped/dead OR Docker's internal healthcheck
#    (90s start_period + 4x30s retries) reports 'unhealthy' AND a live exec check also fails.
#    NEVER restart while 'starting' or because of an unmapped host port!
STATE=$(docker inspect -f '{{.State.Status}}:{{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}}' jellyfin 2>/dev/null || echo "missing:none")
case "$STATE" in
  running:healthy|running:starting|created:*)
    ;;
  running:none)
    if ! docker exec jellyfin curl -fsS -m 8 http://127.0.0.1:8096/health >/dev/null 2>&1; then
      sleep 8
      if ! docker exec jellyfin curl -fsS -m 8 http://127.0.0.1:8096/health >/dev/null 2>&1; then
        logger -t jellyfin-watchdog "Jellyfin failed internal healthcheck twice — restarting"
        cd /opt/streaming && docker compose restart jellyfin || true
      fi
    fi
    ;;
  running:unhealthy)
    if ! docker exec jellyfin curl -fsS -m 8 http://127.0.0.1:8096/health >/dev/null 2>&1; then
      logger -t jellyfin-watchdog "Jellyfin container is $STATE — restarting"
      cd /opt/streaming && docker compose restart jellyfin || true
    fi
    ;;
  *)
    logger -t jellyfin-watchdog "Jellyfin container state is $STATE — starting via compose"
    cd /opt/streaming && docker compose up -d jellyfin || true
    ;;
esac

# 2. If root disk ever exceeds 92%, evict rclone VFS caches & prune stopped containers
USE_PCT=$(df --output=pcent / | tail -1 | tr -dc '0-9')
if [ "${USE_PCT:-0}" -ge 92 ]; then
  logger -t jellyfin-watchdog "Root disk at ${USE_PCT}% — clearing rclone caches"
  systemctl stop rclone-gdrive rclone-afostodata || true
  rm -rf /home/ubuntu/.cache/rclone/vfs/* /home/ubuntu/.cache/rclone/vfsMeta/* \
         /home/ubuntu/.cache/rclone-afostodata/vfs/* /home/ubuntu/.cache/rclone-afostodata/vfsMeta/* || true
  systemctl start rclone-gdrive rclone-afostodata || true
  docker image prune -f >/dev/null 2>&1 || true
fi
EOF
sudo chmod +x /usr/local/bin/jellyfin-watchdog.sh

echo "==> 3. Ensuring modern rclone (for parallel --vfs-read-chunk-streams) & installing rclone services"
ACTIVE_RCLONE="$(command -v rclone || echo /usr/bin/rclone)"
if [ "$ACTIVE_RCLONE" != "/usr/bin/rclone" ] && [ -x "$ACTIVE_RCLONE" ]; then
  sudo cp -f "$ACTIVE_RCLONE" /usr/bin/rclone
  sudo chmod 755 /usr/bin/rclone
fi

MOUNT_HELP="$(/usr/bin/rclone mount --help 2>&1 || true)"
if [[ "$MOUNT_HELP" != *"--vfs-read-chunk-streams"* ]]; then
  echo "   Upgrading rclone to latest stable for parallel Google Drive chunk streaming..."
  sudo apt-get update -qq >/dev/null 2>&1 || true
  sudo apt-get install -y -qq unzip >/dev/null 2>&1 || true
  curl -fsSL https://rclone.org/install.sh | sudo bash || true
  ACTIVE_RCLONE="$(command -v rclone || echo /usr/bin/rclone)"
  if [ "$ACTIVE_RCLONE" != "/usr/bin/rclone" ] && [ -x "$ACTIVE_RCLONE" ]; then
    sudo cp -f "$ACTIVE_RCLONE" /usr/bin/rclone
    sudo chmod 755 /usr/bin/rclone
  fi
  MOUNT_HELP="$(/usr/bin/rclone mount --help 2>&1 || true)"
fi

CACHE_BUST="$(date +%s)"
curl -fsSL "https://raw.githubusercontent.com/gdatcu/qualiadept-stream/main/oracle-vm/rclone-gdrive.service?cb=${CACHE_BUST}" \
  | sudo tee /etc/systemd/system/rclone-gdrive.service >/dev/null
curl -fsSL "https://raw.githubusercontent.com/gdatcu/qualiadept-stream/main/oracle-vm/rclone-afostodata.service?cb=${CACHE_BUST}" \
  | sudo tee /etc/systemd/system/rclone-afostodata.service >/dev/null

if [[ "$MOUNT_HELP" == *"--vfs-read-chunk-streams"* ]]; then
  RCLONE_VER="$(/usr/bin/rclone --version 2>/dev/null || true)"
  echo "   Enabled --vfs-read-chunk-streams 4 on ${RCLONE_VER%%$'\n'*}!"
  # Also enable parallel chunk streaming on encrypted /mnt/vault and /mnt/media-enc mounts if present
  for unit in /etc/systemd/system/rclone-vault.service /etc/systemd/system/rclone-media-enc.service; do
    if [ -f "$unit" ] && ! grep -q -- '--vfs-read-chunk-streams' "$unit"; then
      if grep -q -- '--vfs-read-chunk-size-limit' "$unit"; then
        sudo sed -i '/--vfs-read-chunk-size-limit/a \  --vfs-read-chunk-streams 4 \\' "$unit"
      elif grep -q -- '--vfs-read-chunk-size' "$unit"; then
        sudo sed -i '/--vfs-read-chunk-size/a \  --vfs-read-chunk-streams 4 \\' "$unit"
      fi
    fi
  done
else
  echo "   rclone --vfs-read-chunk-streams not supported by installed binary; keeping safe legacy mount flags"
  for unit in /etc/systemd/system/rclone-gdrive.service /etc/systemd/system/rclone-afostodata.service; do
    sudo sed -i '/--vfs-read-chunk-streams/d' "$unit"
  done
fi

echo "==> 4. Installing A Fost Odata indexer & systemd timer"
sudo mkdir -p /mnt/gdrive /mnt/afostodata /mnt/media-enc /mnt/vault /opt/streaming/afostodata/by-id
sudo chown -R ubuntu:ubuntu /opt/streaming/afostodata || true
curl -fsSL https://raw.githubusercontent.com/gdatcu/qualiadept-stream/main/oracle-vm/sync-afostodata-index.sh \
  | sudo tee /usr/local/bin/sync-afostodata-index.sh >/dev/null
sudo chmod +x /usr/local/bin/sync-afostodata-index.sh
curl -fsSL https://raw.githubusercontent.com/gdatcu/qualiadept-stream/main/oracle-vm/afostodata-index.service \
  | sudo tee /etc/systemd/system/afostodata-index.service >/dev/null
curl -fsSL https://raw.githubusercontent.com/gdatcu/qualiadept-stream/main/oracle-vm/afostodata-index.timer \
  | sudo tee /etc/systemd/system/afostodata-index.timer >/dev/null

echo "==> 5. Installing hardened Caddyfile & docker-compose.yml (HTTP/3 QUIC UDP 443 + unbuffered flush_interval -1 + 6 GB RAM tmpfs)"
sudo mkdir -p /opt/streaming
curl -fsSL https://raw.githubusercontent.com/gdatcu/qualiadept-stream/main/oracle-vm/Caddyfile \
  | sudo tee /opt/streaming/Caddyfile >/dev/null
curl -fsSL https://raw.githubusercontent.com/gdatcu/qualiadept-stream/main/oracle-vm/docker-compose.yml \
  | sudo tee /opt/streaming/docker-compose.yml >/dev/null

# Allow UDP 443 in host iptables for HTTP/3 (QUIC) over mobile 4G/5G networks
if command -v iptables >/dev/null 2>&1; then
  sudo iptables -C INPUT -p udp --dport 443 -j ACCEPT 2>/dev/null \
    || sudo iptables -I INPUT 1 -p udp --dport 443 -j ACCEPT || true
fi
if command -v netfilter-persistent >/dev/null 2>&1; then
  sudo netfilter-persistent save >/dev/null 2>&1 || true
fi

echo "==> 6. Tuning Jellyfin ARM64 transcoding (superfast + throttling) & disabling heavy cloud thumbnail extraction"
sudo docker stop jellyfin >/dev/null 2>&1 || true
sudo rm -rf /opt/streaming/jellyfin/cache/transcodes/* || true

sudo python3 - <<'PY' || true
import glob
import os
import shutil
import xml.etree.ElementTree as ET

def set_xml_tag(root, tag, value):
    el = root.find(tag)
    if el is None:
        el = ET.SubElement(root, tag)
    if el.text != value:
        el.text = value
        return True
    return False

enc_candidates = [
    "/opt/streaming/jellyfin/config/config/encoding.xml",
    "/opt/streaming/jellyfin/config/encoding.xml",
]
for enc_path in enc_candidates:
    if os.path.isfile(enc_path):
        if not os.path.isfile(enc_path + ".bak"):
            shutil.copy2(enc_path, enc_path + ".bak")
        tree = ET.parse(enc_path)
        root = tree.getroot()
        changed = False
        changed |= set_xml_tag(root, "EnableThrottling", "true")
        changed |= set_xml_tag(root, "ThrottleDelaySeconds", "120")
        changed |= set_xml_tag(root, "H264Preset", "superfast")
        changed |= set_xml_tag(root, "EncodingThreadCount", "-1")
        if changed:
            ET.indent(tree, space="  ")
            tree.write(enc_path, encoding="utf-8", xml_declaration=True)
            print(f"   Updated {enc_path}")

for opt_path in glob.glob("/opt/streaming/jellyfin/config/root/default/*/options.xml"):
    if not os.path.isfile(opt_path):
        continue
    if not os.path.isfile(opt_path + ".bak"):
        shutil.copy2(opt_path, opt_path + ".bak")
    tree = ET.parse(opt_path)
    root = tree.getroot()
    changed = False
    for tag in (
        "EnableChapterImageExtraction",
        "ExtractChapterImagesDuringLibraryScan",
        "EnableTrickplayImageExtraction",
        "ExtractTrickplayImagesDuringLibraryScan",
    ):
        changed |= set_xml_tag(root, tag, "false")
    if changed:
        ET.indent(tree, space="  ")
        tree.write(opt_path, encoding="utf-8", xml_declaration=True)
        print(f"   Updated {opt_path}")
PY

echo "==> 7. Reloading rclone mounts, building A Fost Odata index & restarting Jellyfin/Caddy"
sudo systemctl daemon-reload
sudo systemctl enable --now rclone-gdrive rclone-afostodata afostodata-index.timer
sudo systemctl restart rclone-gdrive rclone-afostodata || true
for extra_svc in rclone-vault rclone-media-enc; do
  if systemctl list-unit-files "${extra_svc}.service" >/dev/null 2>&1 && systemctl is-enabled "${extra_svc}" >/dev/null 2>&1; then
    sudo systemctl restart "${extra_svc}" || true
  fi
done
sleep 2
if [ ! -s /opt/streaming/afostodata/manifest.json ]; then
  sudo /usr/local/bin/sync-afostodata-index.sh || true
fi
cd /opt/streaming
sudo docker compose up -d --force-recreate
sudo docker exec caddy caddy reload --config /etc/caddy/Caddyfile >/dev/null 2>&1 || true

sudo tee /etc/cron.d/jellyfin-watchdog >/dev/null <<'EOF'
*/2 * * * * root /usr/local/bin/jellyfin-watchdog.sh
EOF
sudo chmod 644 /etc/cron.d/jellyfin-watchdog

echo "==> 8. Waiting for Jellyfin health endpoint to report Healthy..."
for i in $(seq 1 30); do
  if curl -fsS -m 4 http://127.0.0.1:8096/health >/dev/null 2>&1; then
    echo "Jellyfin is UP and Healthy on 127.0.0.1:8096!"
    break
  fi
  sleep 2
done

echo "==> Done! Verifying status:"
df -h /
sudo docker ps --format "table {{.Names}}\t{{.Status}}\t{{.Ports}}"
