#!/usr/bin/env bash
# Installs daily encrypted backups + internal VM Discord health monitoring on qualiadept-media.
# Usage on Oracle VM:
#   curl -fsSL https://raw.githubusercontent.com/gdatcu/qualiadept-stream/main/oracle-vm/setup-backup-and-monitor.sh -o /tmp/setup-backup-and-monitor.sh && bash /tmp/setup-backup-and-monitor.sh

set -euo pipefail

RAW_BASE="https://raw.githubusercontent.com/gdatcu/qualiadept-stream/main/oracle-vm"
ENV_FILE="/etc/default/infra-backup"
RCLONE_CONF="/home/ubuntu/.config/rclone/rclone.conf"

echo "==> 1. Downloading backup & monitor scripts..."
curl -fsSL "${RAW_BASE}/backup-infra.sh" | sudo tee /usr/local/bin/backup-infra.sh >/dev/null
curl -fsSL "${RAW_BASE}/restore-infra.sh" | sudo tee /usr/local/bin/restore-infra.sh >/dev/null
curl -fsSL "${RAW_BASE}/vm-health-monitor.sh" | sudo tee /usr/local/bin/vm-health-monitor.sh >/dev/null
sudo chmod +x /usr/local/bin/backup-infra.sh /usr/local/bin/restore-infra.sh /usr/local/bin/vm-health-monitor.sh

echo "==> 2. Installing systemd services & timers..."
for unit in infra-backup.service infra-backup.timer vm-health-monitor.service vm-health-monitor.timer; do
  curl -fsSL "${RAW_BASE}/${unit}" | sudo tee "/etc/systemd/system/${unit}" >/dev/null
done

sudo mkdir -p /var/lib/infra-monitor

if [ ! -f "$ENV_FILE" ]; then
  echo ""
  echo "==> 3. Creating ${ENV_FILE}..."
  if [ -f "$RCLONE_CONF" ]; then
    echo "Available rclone remotes in ${RCLONE_CONF}:"
    rclone --config "$RCLONE_CONF" listremotes | sed 's/^/  - /'
  fi

  DISCORD_URL=""
  REMOTES_INPUT=""
  if [ -e /dev/tty ]; then
    read -rp "Paste Discord Webhook URL (or leave empty to skip Discord): " DISCORD_URL </dev/tty || true
    echo ""
    echo "Enter rclone destination(s) for backups (space-separated)."
    echo "Examples:"
    echo "  oci-backup:qualiadept-backups"
    echo "  gdrive-rw:qualiadept_stream/infra-backups"
    echo "  oci-backup:qualiadept-backups gdrive-rw:qualiadept_stream/infra-backups"
    read -rp "BACKUP_REMOTES [gdrive-rw:qualiadept_stream/infra-backups]: " REMOTES_INPUT </dev/tty || true
  fi
  REMOTES_INPUT="${REMOTES_INPUT:-gdrive-rw:qualiadept_stream/infra-backups}"
  GEN_PASS=$(openssl rand -base64 32 | tr -d '\n')

  sudo tee "$ENV_FILE" >/dev/null <<EOF
# Encrypted infra backup & Discord monitor configuration
DISCORD_WEBHOOK_URL="${DISCORD_URL}"
BACKUP_REMOTES="${REMOTES_INPUT}"
BACKUP_PASSPHRASE="${GEN_PASS}"
RETENTION_DAYS=14
NOTIFY_ON_SUCCESS=1
DISK_WARN_PCT=85
DISK_CRIT_PCT=92
EOF
  sudo chmod 600 "$ENV_FILE"

  echo ""
  echo "=================================================================="
  echo " IMPORTANT: Save this BACKUP_PASSPHRASE in your password manager!"
  echo " Without it, you cannot decrypt backup-*.tar.gz.enc archives:"
  echo ""
  echo "   ${GEN_PASS}"
  echo "=================================================================="
  echo ""
else
  echo "==> 3. Existing ${ENV_FILE} preserved (edit with: sudo nano ${ENV_FILE})."
fi

echo "==> 4. Enabling systemd timers (daily backup 03:15 UTC + 5m health monitor)..."
sudo systemctl daemon-reload
sudo systemctl enable --now infra-backup.timer vm-health-monitor.timer

echo "==> 5. Running initial health check..."
sudo /usr/local/bin/vm-health-monitor.sh || true

echo "==> 6. Testing backup right now..."
if sudo /usr/local/bin/backup-infra.sh; then
  echo ""
  echo "All done! Timers active:"
  sudo systemctl list-timers 'infra-backup*' 'vm-health-monitor*' --no-pager
else
  echo ""
  echo "WARNING: Test backup failed (check BACKUP_REMOTES / rclone remote in ${ENV_FILE})."
  exit 1
fi
