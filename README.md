# Qualiadept Stream

Custom HBO Max / Netflix-style private streaming web & mobile app for **`stream.qualiadept.eu`** (Hostico cPanel) backed by **Jellyfin + `rclone` + Caddy** on an **Oracle Cloud Always Free VM** (`https://media.qualiadept.eu`) streaming from **Google Drive**.

## Quick Start (Local Preview)

```bash
npm install
npm run dev
```

Open `http://localhost:5173` and sign in with `https://media.qualiadept.eu` (or click **Launch Demo Preview**).

---

## Automatic Deployment to Hostico (`stream.qualiadept.eu`)

Every push to `main` runs `.github/workflows/release-pipeline.yml`: unit, integration and static security tests, the build, Playwright E2E (Desktop Chrome + Mobile Android) and the Android APK with Appium. Only when all of them pass does its **Gated Production Deploy** job upload `dist/` to Hostico over FTPS, publish the APK under `downloads/` and create the GitHub Release. Pull requests run the same tests without deploying. Changes only to Markdown files, `AGENTS.md`, `.agents/`, `oracle-vm/` or `cloudflare-monitor/` don't trigger it.

### One-Time Setup:
1. In **Hostico cPanel → Domains**, create subdomain **`stream.qualiadept.eu`** (Document Root e.g. `stream.qualiadept.eu` or `public_html/stream`).
2. In **Hostico cPanel → FTP Accounts**, create an FTP user (e.g. `deploy@qualiadept.eu`) with **Directory** set directly to that subdomain's folder.
3. In **GitHub → Settings → Secrets and variables → Actions**, add:
   - `FTP_SERVER` — your Hostico FTP host (e.g. `ftp.qualiadept.eu` or your Hostico server hostname)
   - `FTP_USERNAME` — full FTP username (e.g. `deploy@qualiadept.eu`)
   - `FTP_PASSWORD` — FTP password
   - *(Optional)* `FTP_SERVER_DIR` — leave unset if the FTP account is already scoped to the subdomain folder (defaults to `./`).

---

## Mobile App (Android APK & iOS/Android PWA)

### 1. Native Android APK (Built Automatically in GitHub Actions)
The same pipeline (`.github/workflows/release-pipeline.yml`, job **Layer 5: Android APK Build & Native Appium E2E**) builds the APK with **Capacitor** on every push to `main`:
1. Open the latest release under **GitHub → Releases** (`vX.Y.Z`, "Qualiadept Stream vX.Y.Z (Android + Samsung TV)") and download **`Qualiadept-Stream-vX.Y.Z.apk`** (the Samsung TV build is the `Qualiadept-Stream-Samsung-TV-Tizen-vX.Y.Z.zip` next to it).
2. Install it on any Android phone or tablet. Installed apps then update themselves from the app (`app-version.json` on `stream.qualiadept.eu/downloads/`).
3. For a pull request, the APK is in the run's **Artifacts** as **`Qualiadept-Stream-Releases`**.

### 2. Installable PWA (Android & iOS)
Open **`https://stream.qualiadept.eu`** on your phone:
- **Android (Chrome):** Menu `⋮` → **Install app** / **Add to Home screen**.
- **iOS (Safari):** Share button → **Add to Home Screen**.

---

## Oracle VM Configs

Ready-to-use backend config files are in `oracle-vm/`:
- `oracle-vm/docker-compose.yml` — Jellyfin + Caddy (auto HTTPS)
- `oracle-vm/Caddyfile` — Reverse proxy for `media.qualiadept.eu`
- `oracle-vm/rclone-gdrive.service` — Systemd service mounting Google Drive read-only with a 70 GB local SSD cache (48 h max age)
- `oracle-vm/rclone-media-enc.service` and `oracle-vm/rclone-vault.service` — Systemd services mounting the encrypted `media-crypt:` (Movies & Shows, `/mnt/media-enc`) and `vault:` (`/mnt/vault`) remotes read-only, without a VFS cache. Copies of the VM units: they go in `/etc/systemd/system/`, then `sudo systemctl daemon-reload`
