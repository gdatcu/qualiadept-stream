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

echo "==> 3. Installing hardened rclone services (70G Jellyfin + 40G A Fost Odata)"
curl -fsSL https://raw.githubusercontent.com/gdatcu/qualiadept-stream/main/oracle-vm/rclone-gdrive.service \
  | sudo tee /etc/systemd/system/rclone-gdrive.service >/dev/null
curl -fsSL https://raw.githubusercontent.com/gdatcu/qualiadept-stream/main/oracle-vm/rclone-afostodata.service \
  | sudo tee /etc/systemd/system/rclone-afostodata.service >/dev/null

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

echo "==> 5. Installing hardened Caddyfile & docker-compose.yml (127.0.0.1:8096 + 6 GB RAM tmpfs + CORS error recovery)"
sudo mkdir -p /opt/streaming
curl -fsSL https://raw.githubusercontent.com/gdatcu/qualiadept-stream/main/oracle-vm/Caddyfile \
  | sudo tee /opt/streaming/Caddyfile >/dev/null
curl -fsSL https://raw.githubusercontent.com/gdatcu/qualiadept-stream/main/oracle-vm/docker-compose.yml \
  | sudo tee /opt/streaming/docker-compose.yml >/dev/null

echo "==> 6. Clearing any leftover SSD transcode segments"
sudo rm -rf /opt/streaming/jellyfin/cache/transcodes/* || true

echo "==> 7. Reloading rclone mounts, building A Fost Odata index & restarting Jellyfin/Caddy"
sudo systemctl daemon-reload
sudo systemctl enable --now rclone-gdrive rclone-afostodata afostodata-index.timer
if ! mountpoint -q /mnt/gdrive; then
  sudo systemctl restart rclone-gdrive
fi
if ! mountpoint -q /mnt/afostodata; then
  sudo systemctl restart rclone-afostodata
fi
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
