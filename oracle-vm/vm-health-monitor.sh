#!/usr/bin/env bash
# Internal VM health monitor with Discord Webhook notifications on state transitions (no spam).
# Reads DISCORD_WEBHOOK_URL from /etc/default/infra-backup.

set -euo pipefail

ENV_FILE="${ENV_FILE:-/etc/default/infra-backup}"
if [ -f "$ENV_FILE" ]; then
  set -a
  # shellcheck disable=SC1090
  source "$ENV_FILE"
  set +a
fi

DISCORD_WEBHOOK_URL="${DISCORD_WEBHOOK_URL:-}"
STATE_FILE="${STATE_FILE:-/var/lib/infra-monitor/state.json}"
HOSTNAME_LABEL="${HOSTNAME_LABEL:-$(hostname)}"
DISK_WARN_PCT="${DISK_WARN_PCT:-85}"
DISK_CRIT_PCT="${DISK_CRIT_PCT:-92}"

[ -n "$DISCORD_WEBHOOK_URL" ] || exit 0
mkdir -p "$(dirname "$STATE_FILE")"

python3 - "$STATE_FILE" "$DISCORD_WEBHOOK_URL" "$HOSTNAME_LABEL" "$DISK_WARN_PCT" "$DISK_CRIT_PCT" <<'PY'
import datetime, json, os, shutil, subprocess, sys, urllib.request

state_file, webhook_url, host, disk_warn_s, disk_crit_s = sys.argv[1:6]
disk_warn = int(disk_warn_s)
disk_crit = int(disk_crit_s)

def run(cmd):
    return subprocess.run(cmd, capture_output=True, text=True, timeout=15)

def check_systemd(unit):
    r = run(["systemctl", "is-active", unit])
    out = r.stdout.strip()
    return (r.returncode == 0 and out == "active", f"state={out or r.stderr.strip()}")

def check_mount_nonempty(path):
    r = run(["mountpoint", "-q", path])
    if r.returncode != 0:
        return (False, "not mounted")
    try:
        entries = os.listdir(path)
        if not entries:
            return (False, "mounted but empty")
        return (True, f"{len(entries)} entries")
    except Exception as exc:
        return (False, str(exc))

def check_container(name, require_health=False):
    r = run(["docker", "inspect", "-f", "{{.State.Status}}|{{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}}", name])
    if r.returncode != 0:
        return (False, "container missing")
    parts = r.stdout.strip().split("|", 1)
    status = parts[0] if parts else "unknown"
    health = parts[1] if len(parts) > 1 else "none"
    if status != "running":
        return (False, f"status={status}, health={health}")
    if require_health and health not in ("healthy", "none", "starting"):
        return (False, f"status={status}, health={health}")
    return (True, f"{status}/{health}")

def check_disk():
    usage = shutil.disk_usage("/")
    pct = round(usage.used * 100 / usage.total)
    free_gb = round(usage.free / (1024 ** 3), 1)
    if pct >= disk_crit:
        return (False, f"CRIT {pct}% used ({free_gb} GB free)")
    if pct >= disk_warn:
        return (False, f"WARN {pct}% used ({free_gb} GB free)")
    return (True, f"{pct}% used ({free_gb} GB free)")

def check_manifest():
    import json as _json
    import subprocess as _sp
    p = "/opt/streaming/afostodata/manifest.json"
    if not os.path.isfile(p) or os.path.getsize(p) < 100:
        return (False, "manifest.json missing or empty")
    try:
        with open(p, "r", encoding="utf-8") as f:
            items = _json.load(f)
    except Exception as e:
        return (False, f"manifest.json invalid JSON: {e}")
    sample = None
    for it in items if isinstance(items, list) else []:
        fid = it.get("id", "")
        ext = os.path.splitext(it.get("name", ""))[1].lower()
        if fid and ext in (".mp3", ".m4a", ".ogg", ".wav", ".flac", ".aac", ".opus", ".epub", ".pdf"):
            sample = f"{fid}{ext}"
            break
    if sample:
        r = _sp.run(
            ["docker", "exec", "caddy", "test", "-r", f"/srv/afostodata/by-id/{sample}"],
            capture_output=True,
            text=True,
            timeout=10,
        )
        if r.returncode != 0:
            return (False, f"by-id symlink unreadable in caddy ({sample}) - restart caddy")
    return (True, f"{len(items)} items ({os.path.getsize(p) // 1024} KB)")

checks = {}
for label, res in [
    ("docker:jellyfin", check_container("jellyfin", require_health=True)),
    ("docker:caddy", check_container("caddy", require_health=False)),
    ("service:rclone-gdrive", check_systemd("rclone-gdrive")),
    ("mount:/mnt/gdrive", check_mount_nonempty("/mnt/gdrive")),
    ("service:rclone-afostodata", check_systemd("rclone-afostodata")),
    ("mount:/mnt/afostodata", check_mount_nonempty("/mnt/afostodata")),
    ("disk:root", check_disk()),
    ("index:manifest.json", check_manifest()),
]:
    checks[label] = {"ok": res[0], "detail": res[1]}

prev = {}
if os.path.isfile(state_file):
    try:
        with open(state_file, "r", encoding="utf-8") as f:
            prev = json.load(f)
    except Exception:
        prev = {}

now_iso = datetime.datetime.now(datetime.timezone.utc).isoformat()
alerts = []
recoveries = []
next_state = {}

for name, cur in checks.items():
    p = prev.get(name, {})
    was_ok = p.get("ok", True)
    fail_streak = 0 if cur["ok"] else int(p.get("failStreak", 0)) + 1
    down_since = p.get("downSince")
    alerted = bool(p.get("alerted", False))

    if not cur["ok"]:
        if not down_since:
            down_since = now_iso
        # Require 2 consecutive failures (~5-10 min) except disk alerts, to avoid transient restart noise
        threshold = 1 if name.startswith("disk:") else 2
        if fail_streak >= threshold and not alerted:
            alerts.append(f"• **{name}**: `{cur['detail']}`")
            alerted = True
    else:
        if alerted:
            recoveries.append(f"• **{name}**: `{cur['detail']}` (revenit)")
        fail_streak = 0
        down_since = None
        alerted = False

    next_state[name] = {
        "ok": cur["ok"],
        "detail": cur["detail"],
        "failStreak": fail_streak,
        "downSince": down_since,
        "alerted": alerted,
    }

with open(state_file, "w", encoding="utf-8") as f:
    json.dump(next_state, f, indent=2)

def post_embed(title, desc, color):
    payload = {
        "embeds": [{
            "title": title,
            "description": desc[:3900],
            "color": color,
            "footer": {"text": f"{host} • VM Monitor"},
            "timestamp": now_iso,
        }]
    }
    req = urllib.request.Request(
        webhook_url,
        data=json.dumps(payload).encode("utf-8"),
        headers={"Content-Type": "application/json", "User-Agent": "QualiadeptMonitor/1.0"},
        method="POST",
    )
    with urllib.request.urlopen(req, timeout=15) as resp:
        resp.read()

if alerts:
    post_embed(f"🚨 Problemă internă pe {host}", "\n".join(alerts), 15158332)
if recoveries:
    post_embed(f"🟢 Servicii revenite pe {host}", "\n".join(recoveries), 3066993)
PY
