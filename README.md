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

Every push to `main` runs `.github/workflows/release-pipeline.yml`: unit, integration and static security tests, the build, Playwright E2E (Desktop Chrome + Mobile Android) and the Android APK with Appium. Only when all of them pass does its **Gated Production Deploy** job upload `dist/` to Hostico over FTPS, publish the APK under `downloads/` and create the GitHub Release. Pull requests run the same tests without deploying. `main` is protected: every change goes in through a pull request, which needs four checks (**Changed files (code or docs only)** and the three test layers) and merges by itself once they pass. Every pull request runs the pipeline; when it changes only Markdown files, `LICENSE`, `.agents/`, `oracle-vm/` or `cloudflare-monitor/`, the Playwright and Android layers are skipped (the unit layer still runs: it also checks the public docs and the `oracle-vm/` scripts). A push to `main` that changes only those files doesn't run it (nothing to rebuild or deploy).

### One-Time Setup:
1. In **Hostico cPanel → Domains**, create subdomain **`stream.qualiadept.eu`** (Document Root e.g. `stream.qualiadept.eu` or `public_html/stream`).
2. In **Hostico cPanel → FTP Accounts**, create an FTP user (`<ftp-user>`, a dedicated deploy account with a long random password) with **Directory** set directly to that subdomain's folder.
3. In **GitHub → Settings → Secrets and variables → Actions**, add:
   - `FTP_SERVER` — your Hostico FTP host (`<ftp-host>`)
   - `FTP_USERNAME` — full FTP username (`<ftp-user>`)
   - `FTP_PASSWORD` — FTP password
   - *(Optional)* `FTP_SERVER_DIR` — leave unset if the FTP account is already scoped to the subdomain folder (defaults to `./`).

Values in angle brackets (`<ftp-host>`, `<ftp-user>`, `<vm-host>`, `<vm-hostname>`, `<vm-user>`, `<rw-remote>`, `<drive-folder>`) are placeholders: this repo is public, so the real host names, user names and Drive folders are kept in the owner's private notes and in the VM's own config, never in the repo.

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

## Adding Movies & Series (Media Format)

These are the rules for every movie and episode that goes into the **Movies** and **Shows** libraries. A file in the right format **Direct Plays**: the browser/PWA, the Android APK and the Samsung TV read it straight from the server, Jellyfin doesn't start ffmpeg, and the VM's 4 ARM cores stay free. Anything else makes Jellyfin start ffmpeg on **every play and every seek**, reading the file over the Google Drive mount.

Measured on this library (Blotto, 29-30 Dec 2026): as an MPEG-2 MKV it took **~11.6 s to start and ~10.9 s per seek**; after conversion to the MP4 below it starts in **1.1 s** and seeks in **2.2 s** (Direct Play, Romanian `.srt` still listed).

The longer Romanian reference (all codecs by tier, bitrates, sizes) is [`MEDIA_FORMAT_GUIDE.md`](MEDIA_FORMAT_GUIDE.md). Where the two differ for Movies & Shows, this section is the rule.

### 1. Target format (upload in this format)

| Part | Use | Notes |
| :--- | :--- | :--- |
| **Container** | **`.mp4`** with **faststart** | The `moov` index must be at the **start** of the file (`ffmpeg -movflags +faststart`, HandBrake **"Web Optimized"**), so playback and seeking start from the first HTTP range request. |
| **Video** | **H.264 (AVC)**, **8-bit `yuv420p`**, **High profile, level 4.1 or lower**, **up to 1080p**, **constant frame rate** | Hardware-decoded on every phone, browser and TV. Keyframe every 2-4 s helps seeking. |
| **Audio** | **AAC-LC**, **stereo recommended**, **128-192 kbps** | 5.1 AAC usually works, but stereo is the safe choice for every device. With several tracks, the **first track is the default**; keep the **language tags** (`ron`, `eng`). |
| **Subtitles** | **External text `.srt` (UTF-8)** next to the video | Named like the video plus language (see Naming). Romanian with ș/ț (comma below), saved as UTF-8 so diacritics don't break. No image-based subtitles inside the file. |

### 2. Upload as is, or convert first?

| What you have | What to do |
| :--- | :--- |
| **MP4 with H.264 8-bit + AAC** (and faststart) | **Upload as is.** If faststart is missing, fix it without re-encoding: `ffmpeg -i in.mp4 -c copy -movflags +faststart out.mp4`. |
| **MKV with H.264 8-bit + AAC** | **Remux only** to MP4: fast (about 1 min per 240 MB episode on the VM) and no quality loss. |
| **MKV with H.264 8-bit + AC3 / E-AC3 / DTS / TrueHD / FLAC / MP3 audio** | **Remux the video, convert the audio to AAC** stereo. |
| **Any file with HEVC/H.265, AV1, VP9, MPEG-2 (DVD), VC-1, MPEG-4 Xvid/DivX, 10-bit H.264, 4K or HDR** | **Convert (re-encode)** to H.264 8-bit 1080p. HEVC/AV1/VP9 Direct Play on some devices (newer TVs and phones) but not in every browser, so this family library keeps H.264 only. |
| **Audio AC3, E-AC3, DTS, DTS-HD, TrueHD, FLAC, PCM, MP3** | **Convert to AAC** (stereo, 192 kbps). |
| **Bitmap subtitles** (DVD/VobSub `dvd_subtitle`, Blu-ray PGS, DVB) | **Can't go into MP4** (and in Jellyfin they force burn-in, full re-encode). Use an external **`.srt`** instead: find one, or make one with OCR in **Subtitle Edit**. |
| **Text subtitles inside the file** (SRT, ASS/SSA, mov_text, WebVTT) | **Extract to `.srt`** next to the video: `ffmpeg -i in.mkv -map 0:s:0 "Title (Year).ro.srt"`. |
| **AVI, WMV, FLV, MPG, VOB, TS, ISO, raw DVD `VIDEO_TS`** | **Convert** to MP4 (for DVD folders, HandBrake reads `VIDEO_TS` directly). |

### 3. Naming and folders (exactly as Jellyfin expects)

```text
Movies/
└── Title (Year)/
    ├── Title (Year).mp4
    ├── Title (Year).ro.srt
    ├── Title (Year).en.srt
    └── Title (Year).ro.forced.srt      (only the forced lines, optional)

Shows/
└── Show (Year)/
    └── Season 01/
        ├── Show - S01E01 - Episode name.mp4
        ├── Show - S01E01 - Episode name.ro.srt
        └── Show - S01E02 - Episode name.mp4
```

- One movie per folder. Nothing else in a movie folder apart from its subtitles and artwork (`poster.jpg`, `fanart.jpg`): no samples, `.nfo` from other tools, `.txt` or extra videos.
- Episodes: `S01E01` with two digits each, season folders `Season 01`, `Season 02`…
- Libraries: **Movies** = `/media-enc/Movies`, **Shows** = `/media-enc/Shows`, **Private** = `/vault`.
- **Never put files in `_replaced-mkv/`** (root of the encrypted remote). It holds the originals the conversion replaced, outside both libraries.
- Media goes in **through the encrypted remotes**, never with the Google Drive web page (a file put straight into `<drive-folder>/media-enc` is not encrypted, so the mount can't read it). The VM mounts are read-only; from the VM, write through the read-write Drive remote set in `~/.config/qualiadept-stream.env` (see [Operating the VM, section 1](#operating-the-vm-runbook)), e.g. `. ~/.config/qualiadept-stream.env && rclone copy "<local folder>" "${MEDIA_REMOTE}Movies/Title (Year)"`. For the Private library use [`scripts/upload-vault.ps1`](scripts/upload-vault.ps1) (it also fixes faststart).

### 4. Check a file before uploading

- **VLC:** *Tools → Codec Information*. You want **H.264** (`avc1`) for the video and **MPEG AAC** for the audio.
- **ffprobe:**
  ```bash
  ffprobe -v error -show_entries stream=codec_type,codec_name,pix_fmt,width,height,field_order -of compact "file.mkv"
  ```
  Want: `codec_name=h264`, `pix_fmt=yuv420p`, `height` 1080 or less, audio `codec_name=aac`. `field_order=tt` or `bb` means interlaced (DVD): deinterlace when converting.
- **After adding, in Jellyfin:** play it, then open the player's *Playback Info* (or *Dashboard → Active devices*): it must say **Direct Play**, not *Transcode* or *Remux*.

### 5. How to convert

**a) On a laptop with HandBrake**
1. Preset **General → Fast 1080p30** (or **HQ 1080p30 Surround** for higher quality).
2. **Summary:** format **MP4**, tick **Web Optimized** (this is faststart).
3. **Video:** encoder **H.264 (x264)**, Constant Quality **RF 19-20**, framerate **Same as source** + **Constant Framerate**. For DVDs, keep the preset's deinterlace filter (*Decomb* / *Bwdif*).
4. **Audio:** **AAC**, **Stereo**, 160-192 kbps; keep the language tracks you need, the main one first.
5. **Subtitles:** add none, and never **Burn In**. Put the `.srt` next to the MP4 instead (HandBrake can't export `.srt`; use the ffmpeg line in section 2 or Subtitle Edit).

**b) With ffmpeg (same result)**
```bash
# Re-encode (MPEG-2 DVD, HEVC, VC-1, 10-bit, AVI ...). Remove "bwdif=...," for progressive sources.
ffmpeg -i "in.mkv" -map 0:v:0 -map 0:a -c:v libx264 -preset veryfast -crf 19 -profile:v high -level 4.1 \
  -vf "bwdif=mode=send_frame:parity=auto:deint=all,format=yuv420p" \
  -c:a aac -b:a 192k -ac 2 -movflags +faststart "Title (Year).mp4"

# Remux (H.264 8-bit already): video copied bit for bit, audio to AAC (use -c:a copy if it is AAC already)
ffmpeg -i "in.mkv" -map 0:v:0 -map 0:a -c:v copy -c:a aac -b:a 192k -ac 2 -movflags +faststart "Title (Year).mp4"
```
(`-preset slow` gives slightly smaller files for more time. Text subtitles: extract with the ffmpeg line in section 2.)

**c) On the VM (for MKVs already in Movies/Shows)**

Upload the MKV the usual way, then convert it on the VM with [`oracle-vm/convert-library.sh`](oracle-vm/convert-library.sh). It converts **only MKVs not done yet**, checks every MP4 (duration, video codec, audio tracks) before uploading, and **never deletes**: the original MKV is moved to `_replaced-mkv/<same path>`; `bash ~/convert-library.sh undo "Movies/Title (Year)"` puts it back. What it does per file: H.264 8-bit → remux; anything else → x264; non-AAC audio → AAC stereo; text subtitles → `.srt` sidecars; bitmap subtitles dropped (`BITMAP_SUBS=drop`, the original keeps them).

Copy [`oracle-vm/run-convert.sh`](oracle-vm/run-convert.sh) and [`oracle-vm/convert-status.sh`](oracle-vm/convert-status.sh) to `~/` on the VM once (next to `~/convert-library.sh`). Then, in the normal ssh shell (not inside tmux), when no conversion is running:
```bash
tmux new -d -s convert 'bash ~/run-convert.sh; exec bash'   # starts it in the background (safe to close ssh)
bash ~/convert-status.sh                                    # progress, any time
```
- **Done** when the last lines say `finished:` and "MKVs still in the library" only counts the titles kept as MKV on purpose.
- **Speed** (30 Dec 2026, `PRESET=veryfast`, 4 threads): remux about **1 min per 240 MB episode**; DVD re-encode about **4 min per 20-min short**, and the MP4 comes out **smaller** than the MPEG-2 source.
- A title that fails (ffmpeg error, duration mismatch) goes to `/opt/streaming/jellyfin/cache/convert/failed.tsv`, stays MKV, and the run goes on; `RETRY_FAILED=1` tries it again.
- **Wrong duration tag:** a complete file whose container claims a different length than its picture and sound fails the duration check. Check where they really end (read-only):
  ```bash
  f="/media-enc/Shows/Show (Year)/Season 01/Show - S01E01 - Name.mkv"
  for s in v:0 a:0; do docker exec jellyfin /usr/lib/jellyfin-ffmpeg/ffprobe -v error -select_streams $s -show_entries packet=pts_time -of csv=p=0 "$f" | grep -v N/A | sort -n | tail -1; done
  ```
  If both end at the length the failed MP4 had (`failed.tsv` names it), the file is complete: convert it again with `TRUST_STREAM_DURATION=1 RETRY_FAILED=1`. The run then checks the MP4 against where the video and audio really end and logs `real length … s (container tag … s)`. It is off by default, so normal runs keep the strict check against the tag.
- **Skip a title on purpose** (it stays MKV and keeps playing):
  ```bash
  printf '%s\tskipped\t%s\tmanual\t-\n' "Movies/Title (Year)/Title (Year).mkv" "$(date -Is)" >> /opt/streaming/jellyfin/cache/convert/state.tsv
  ```
  To convert it later, delete that line from `state.tsv` (`grep -vF "Title (Year)" state.tsv > state.tmp && mv state.tmp state.tsv`).
- Don't run `sudo reboot` while a conversion is running.

### 6. After adding or converting

- **Jellyfin → Dashboard → Libraries → Scan All Libraries** (or wait for the mount's 1-minute change poll and the next scheduled scan).
- **Watch progress survives** the `.mkv` → `.mp4` change (checked on Perfect Day: kept at 8%).
- If a title shows a wrong name or artwork (e.g. "Episodul 13" instead of the episode title), open it and use **Refresh metadata**.
- Check one title plays as **Direct Play** (section 4).

### 7. Known exceptions (stay MKV)

None: since 31 Dec 2026 the whole library is MP4. The last two MKVs, **Alphablocks (2010) S02E02 "In"** and **S02E06 "Cat"**, had a wrong container duration tag (652 s and 358 s, while picture and sound end at about 306 s), so the episodes were complete; they were converted with `TRUST_STREAM_DURATION=1 RETRY_FAILED=1` (section 5c, "Wrong duration tag"). Use the same setting for any new file whose duration tag is wrong. A title you skip on purpose (section 5c) stays MKV and keeps playing through ffmpeg.

Removed from the library on 31 Dec 2026 instead of being kept as MKV: **Drawn Together (2026)** (its 4.5 GB remux upload hung for more than an hour) and **The Magic Faraway Tree (2026)** (Google Drive refused the 13.3 GB MP4 upload with HTTP 429). See [Operating the VM](#operating-the-vm-runbook), sections 6 and 7.

---

## Operating the VM (runbook)

The media backend runs on an **Oracle Cloud Always Free VM** (Ubuntu 24.04 ARM64): **Jellyfin** and **Caddy** in Docker, the media from **Google Drive** through `rclone` mounts. CI never touches the VM: the files in `oracle-vm/` are copied there by hand (section 4). Each block below is meant to be pasted **whole** into the ssh window. Converting MKVs is in [Adding Movies & Series, section 5c](#adding-movies--series-media-format).

### 1. Log in from Windows

1. Start menu → type `PowerShell` → Enter.
2. Log in with your key file:
   ```powershell
   ssh -i "<key file>" <vm-user>@<vm-host>
   ```
   Don't know where the key is? This lists the candidates:
   ```powershell
   Get-ChildItem $HOME -Recurse -Include *.key,*.pem,ssh-key* -ErrorAction SilentlyContinue | Select-Object FullName
   ```
3. You're in when the last line ends in `<vm-user>@<vm-hostname>:~$`. Paste with a **right-click** in the window.

Once per VM, save the read-write media remote in a private settings file. `run-convert.sh` and the commands below read it, so the real remote and Drive folder never have to be typed into (or copied from) the repo. Fill in the two placeholders from the private notes:
```bash
mkdir -p ~/.config && printf '%s\n' "MEDIA_REMOTE=\"media-crypt,remote='<rw-remote>:<drive-folder>/media-enc':\"" > ~/.config/qualiadept-stream.env && chmod 600 ~/.config/qualiadept-stream.env
. ~/.config/qualiadept-stream.env && echo "$MEDIA_REMOTE"
```
`<rw-remote>` is the rclone remote with full Drive access (the mounts use a read-only one), `<drive-folder>` the Drive folder that holds `media-enc`. Writing through the encrypted remote needs this connection-string form: the `RCLONE_CONFIG_…` environment overrides ignore remote names with a hyphen.

The daily backup job (`oracle-vm/setup-backup-and-monitor.sh`) reads its destination from the same file. Add it once, then the setup script offers it as the default (without it, the script asks for one):
```bash
printf '%s\n' 'BACKUP_REMOTE="<rw-remote>:<drive-folder>/infra-backups"' >> ~/.config/qualiadept-stream.env
```

- **Frozen window:** press **Enter**, then **`~`** and **`.`**: that closes the connection; log in again. Jobs started in tmux keep running.
- **The VM clock is UTC**: Bucharest is 2 h ahead in winter (3 h in summer). Log lines and `date` show UTC.

### 2. Normal shell vs tmux (read this first)

|  | Normal ssh shell | Inside tmux |
| :--- | :--- | :--- |
| **How to tell** | No bar at the bottom | **Green bar** at the bottom |
| **When you close the window** | Whatever runs in it **stops** | Keeps running |
| **Use it for** | Short commands, checks, starting jobs | Long jobs (conversions, big uploads) |

- **Leave tmux with Ctrl+B, then D** (detach). **Never press Ctrl+C** inside tmux unless you want to **stop** the job.
- Settings made with `export` exist **only in the shell where you typed them**: a variable set in the normal shell is missing inside tmux, and the other way round. So a long job runs from a script that sets its own settings (like `~/run-convert.sh`) and is started **from the normal shell**, detached:
  ```bash
  tmux new -d -s <name> '<command>; exec bash'
  ```
- Everyday commands:
  ```bash
  tmux ls                                                            # sessions ("no server running" = none)
  tmux capture-pane -pt convert -S -40 | grep -v '^$' | tail -n 20   # read-only peek, doesn't attach
  tmux attach -t convert                                             # watch live; leave with Ctrl+B, then D
  tmux kill-session -t convert                                       # stop and remove a session
  ```
- `duplicate session: convert` means a session with that name already exists: peek at it, kill it if it's idle, then start again.
- Never paste a block that starts with `tmux new` (without `-d`): the lines after it run **outside** tmux.

### 3. Health check (read-only, changes nothing)

```bash
uptime; free -h; df -h / /opt/streaming/jellyfin/cache
systemctl list-units 'rclone*' --all --no-pager
for m in /mnt/gdrive /mnt/media-enc /mnt/vault /mnt/afostodata; do mountpoint -q "$m" && echo "OK           $m" || echo "NOT MOUNTED  $m"; done
docker ps --format 'table {{.Names}}\t{{.Status}}\t{{.Image}}'
docker exec jellyfin df -h /cache/transcodes
docker logs --tail 50 jellyfin 2>&1 | grep -iE 'error|warn' | tail -n 15
docker logs --tail 30 caddy 2>&1 | tail -n 10
curl -sI https://media.qualiadept.eu | head -n 1
tmux ls 2>/dev/null || echo "no tmux sessions"
```

Good output:
- the four units `rclone-afostodata`, `rclone-gdrive`, `rclone-media-enc`, `rclone-vault` are `loaded active running`, and all four mounts say `OK`;
- `docker ps`: `jellyfin` is `Up … (healthy)` and `caddy` is `Up …`;
- `/cache/transcodes` (Jellyfin's 6 GB RAM disk for live transcodes) is well below 100 % (full = playback errors: turn on **Delete segments**, section 8, or restart Jellyfin);
- disk `/` below about 85 %;
- `curl` answers `HTTP/2 200` or `HTTP/2 302`;
- a few Jellyfin warnings are normal; repeated errors about `/media-enc` or `/vault` point to a mount.

Fixing things:
```bash
sudo systemctl restart rclone-media-enc.service            # one mount (also rclone-vault, rclone-gdrive, rclone-afostodata)
journalctl -u rclone-media-enc.service -n 30 --no-pager    # why a mount failed
cd "$(docker inspect jellyfin --format '{{ index .Config.Labels "com.docker.compose.project.working_dir" }}')" && pwd   # the folder with docker-compose.yml
docker compose restart jellyfin                            # or: docker compose restart caddy
```
**Don't restart Jellyfin while a conversion runs**: `convert-library.sh` uses Jellyfin's own ffmpeg (`docker exec jellyfin …`).

### 4. Deploying a file from `oracle-vm/`

The deploy pipeline never copies these to the VM. Always: download as `.new`, compare, back up, then put it in place.

```bash
F=Caddyfile; DEST=/opt/streaming/Caddyfile        # set both: the repo file name and where it lives on the VM
curl -fsSL "https://raw.githubusercontent.com/gdatcu/qualiadept-stream/main/oracle-vm/$F" -o "/tmp/$F.new"
diff -u "$DEST" "/tmp/$F.new"                      # read it: only the changes you expect?
sudo cp -a "$DEST" "$DEST.bak-$(date +%Y%m%d)"     # backup next to the original
sudo cp "/tmp/$F.new" "$DEST"                      # overwrite in place (keeps owner, and the same file for Docker)
```

| File | Lives on the VM at | Then |
| :--- | :--- | :--- |
| `rclone-*.service` | `/etc/systemd/system/` | `sudo systemctl daemon-reload && sudo systemctl restart <unit>` (not while a conversion runs or someone is watching) |
| `Caddyfile` | `/opt/streaming/Caddyfile` | `docker exec caddy caddy reload --config /etc/caddy/Caddyfile` (if the reload fails, the old config stays active). Overwrite it with `cp`, not `mv`: the container mounts that single file and wouldn't see a replaced one until a restart |
| `docker-compose.yml` | the folder from section 3 | `docker compose pull && docker compose up -d`. The repo pins Jellyfin to `12.4`; the VM copy may still say `:latest`, so diff first |
| `convert-library.sh`, `run-convert.sh`, `convert-status.sh` | `~/` | Atomic, safe even while a run is going: `curl -fsSL https://raw.githubusercontent.com/gdatcu/qualiadept-stream/main/oracle-vm/convert-library.sh -o ~/convert-library.sh.new && mv ~/convert-library.sh.new ~/convert-library.sh`. Never `curl -o ~/convert-library.sh` straight over a running script: bash reads a script while it runs it |

### 5. Reboot and updates

Only when **no conversion is running** and nobody is watching.

```bash
tmux ls 2>/dev/null || echo "no tmux sessions"; bash ~/convert-status.sh
[ -f /var/run/reboot-required ] && cat /var/run/reboot-required     # is a restart pending?
sudo apt update && apt list --upgradable
```
Then:
```bash
sudo apt upgrade        # if it asks about a changed config file, keep the installed version (the default)
sudo reboot
```
Wait about 2 minutes, log in again and run the health check (section 3): the rclone units and both containers start by themselves (`restart: unless-stopped`). **Never run `do-release-upgrade`** (a new Ubuntu release is offered) without a plan: it can break Docker and Jellyfin.

### 6. Google Drive limits

- Big uploads can trigger **HTTP 429** with a Google "Sorry… your computer or network may be sending automated queries" page. Playback keeps working; **writes** are blocked for hours. When it happens, stop and **don't restart big uploads the same day**.
- `run-convert.sh` uses these throttles; use the same for any big manual `rclone copy`: `RCLONE_DRIVE_CHUNK_SIZE=256M` (far fewer requests per file than the default 8M), `RCLONE_TPSLIMIT=2`, `RCLONE_TPSLIMIT_BURST=1`, `RCLONE_DRIVE_PACER_MIN_SLEEP=500ms`, `RCLONE_RETRIES=10`, `RCLONE_RETRIES_SLEEP=60s`, `RCLONE_LOW_LEVEL_RETRIES=20`.
- Measured 30-31 Dec 2026: files up to about **4.4 GB** uploaded fine; a **13.3 GB** upload failed with 429 after 10 attempts, and one 4.5 GB upload hung for more than an hour. Re-encode very large files smaller before uploading ([Adding Movies & Series, section 5](#adding-movies--series-media-format)).
- Before a big job, test that Drive accepts writes (a tiny file, one try):
  ```bash
  . ~/.config/qualiadept-stream.env && R="$MEDIA_REMOTE"
  date | rclone rcat --retries 1 --low-level-retries 1 "${R}_replaced-mkv/.write-test" && rclone deletefile "${R}_replaced-mkv/.write-test" && echo "DRIVE OK"
  ```
  A `NOTICE: … --checksum is in use … falling back to --size-only` line is harmless (encrypted remotes have no shared checksums).

### 7. Removing a title from the library

```bash
. ~/.config/qualiadept-stream.env && R="$MEDIA_REMOTE"
rclone lsl "${R}Movies/Title (Year)"       # look first: exactly the files you mean?
rclone purge "${R}Movies/Title (Year)"     # deletes the whole movie folder
```
- One episode: `rclone deletefile "${R}Shows/Show (Year)/Season 01/Show - S01E01 - Episode name.mp4"` (and its `.srt` files).
- Deleted files go to **Google Drive's trash for 30 days**. Their names there are encrypted, so restore through rclone, not the Drive web page.
- Then **Scan All Libraries** (section 8) so the app stops listing it.
- A converted title also has its original in `_replaced-mkv/<same path>`. Delete it there only on purpose (`rclone purge "${R}_replaced-mkv/Movies/Title (Year)"`); never delete anything else in `_replaced-mkv/`.

### 8. Jellyfin admin tasks (web)

Open `https://media.qualiadept.eu`, sign in with the admin account, then **Dashboard**:
- **Libraries → Scan All Libraries**: after adding, converting or removing titles.
- **Playback → Resume**: Jellyfin saves a watch position only between the minimum (default **5 %**) and maximum (default **90 %**) resume percentage, and only for items longer than the **minimum resume duration** (default **300 s**). Set that to **60 s** so short episodes (about 5 min) keep their position too.
- **Playback → Transcoding**: tick **Delete segments** (the transcode folder is a 6 GB RAM disk).
- **Dashboard home → Active devices**, or the player's *Playback Info*: check a title plays as **Direct Play**.

### 9. The app side

Nothing to do on the VM for app changes: `stream.qualiadept.eu` deploys itself from `main` ([Automatic Deployment](#automatic-deployment-to-hostico-streamqualiadepteu)), and installed Android/TV apps read `downloads/app-version.json` and offer the update themselves. The app talks only to `https://media.qualiadept.eu` (Caddy in front of Jellyfin).

---

## Oracle VM Configs

Ready-to-use backend config files are in `oracle-vm/` (how to deploy them and run the VM: [Operating the VM](#operating-the-vm-runbook)):
- `oracle-vm/docker-compose.yml` — Jellyfin + Caddy (auto HTTPS)
- `oracle-vm/Caddyfile` — Reverse proxy for `media.qualiadept.eu`
- `oracle-vm/rclone-gdrive.service` — Systemd service mounting Google Drive read-only with a 70 GB local SSD cache (48 h max age)
- `oracle-vm/rclone-media-enc.service` and `oracle-vm/rclone-vault.service` — Systemd services mounting the encrypted `media-crypt:` (Movies & Shows, `/mnt/media-enc`) and `vault:` (`/mnt/vault`) remotes read-only, without a VFS cache. Copies of the VM units: they go in `/etc/systemd/system/`, then `sudo systemctl daemon-reload`
- `oracle-vm/convert-library.sh` — One-time MKV → MP4 library conversion (see **Adding Movies & Series**, section 5c)
- `oracle-vm/run-convert.sh` and `oracle-vm/convert-status.sh` — VM helpers that start the conversion in the background with the working settings and show its progress; copy them to `~/` on the VM. `run-convert.sh` reads the media remote from `~/.config/qualiadept-stream.env` ([Operating the VM, section 1](#operating-the-vm-runbook))
