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

echo "==> 2. Installing hardened rclone services (70G Jellyfin + 40G A Fost Odata)"
curl -fsSL https://raw.githubusercontent.com/gdatcu/qualiadept-stream/main/oracle-vm/rclone-gdrive.service \
  | sudo tee /etc/systemd/system/rclone-gdrive.service >/dev/null
curl -fsSL https://raw.githubusercontent.com/gdatcu/qualiadept-stream/main/oracle-vm/rclone-afostodata.service \
  | sudo tee /etc/systemd/system/rclone-afostodata.service >/dev/null

echo "==> 3. Installing A Fost Odata indexer & systemd timer"
sudo mkdir -p /mnt/gdrive /mnt/afostodata /opt/streaming/afostodata/by-id
sudo chown -R ubuntu:ubuntu /mnt/afostodata /opt/streaming/afostodata || true
curl -fsSL https://raw.githubusercontent.com/gdatcu/qualiadept-stream/main/oracle-vm/sync-afostodata-index.sh \
  | sudo tee /usr/local/bin/sync-afostodata-index.sh >/dev/null
sudo chmod +x /usr/local/bin/sync-afostodata-index.sh
curl -fsSL https://raw.githubusercontent.com/gdatcu/qualiadept-stream/main/oracle-vm/afostodata-index.service \
  | sudo tee /etc/systemd/system/afostodata-index.service >/dev/null
curl -fsSL https://raw.githubusercontent.com/gdatcu/qualiadept-stream/main/oracle-vm/afostodata-index.timer \
  | sudo tee /etc/systemd/system/afostodata-index.timer >/dev/null

echo "==> 4. Installing hardened Caddyfile & docker-compose.yml (6 GB RAM tmpfs transcodes + log rotation + healthcheck)"
sudo mkdir -p /opt/streaming
curl -fsSL https://raw.githubusercontent.com/gdatcu/qualiadept-stream/main/oracle-vm/Caddyfile \
  | sudo tee /opt/streaming/Caddyfile >/dev/null
curl -fsSL https://raw.githubusercontent.com/gdatcu/qualiadept-stream/main/oracle-vm/docker-compose.yml \
  | sudo tee /opt/streaming/docker-compose.yml >/dev/null

echo "==> 5. Clearing any leftover SSD transcode segments"
sudo rm -rf /opt/streaming/jellyfin/cache/transcodes/* || true

echo "==> 6. Reloading rclone mounts, building A Fost Odata index & restarting Jellyfin/Caddy"
sudo systemctl daemon-reload
sudo systemctl enable --now rclone-gdrive rclone-afostodata afostodata-index.timer
sudo systemctl restart rclone-gdrive rclone-afostodata
sleep 3
sudo /usr/local/bin/sync-afostodata-index.sh || true
cd /opt/streaming
sudo docker compose up -d --force-recreate

echo "==> 7. Installing lightweight 2-minute watchdog (auto-restarts Jellyfin if unhealthy or disk critical)"
sudo tee /usr/local/bin/jellyfin-watchdog.sh >/dev/null <<'EOF'
#!/usr/bin/env bash
set -euo pipefail

# 1. If Jellyfin health endpoint fails twice, restart container automatically
if ! curl -fsS -m 5 http://127.0.0.1:8096/health >/dev/null 2>&1; then
  sleep 5
  if ! curl -fsS -m 5 http://127.0.0.1:8096/health >/dev/null 2>&1; then
    logger -t jellyfin-watchdog "Jellyfin unhealthy — restarting container"
    cd /opt/streaming && docker compose restart jellyfin || true
  fi
fi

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

sudo tee /etc/cron.d/jellyfin-watchdog >/dev/null <<'EOF'
*/2 * * * * root /usr/local/bin/jellyfin-watchdog.sh
EOF
sudo chmod 644 /etc/cron.d/jellyfin-watchdog

echo "==> Done! Verifying status:"
df -h /
sudo docker ps --format "table {{.Names}}\t{{.Status}}"
