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
- Media goes in **through the encrypted remotes**, never with the Google Drive web page (a file put straight into `qualiadept_stream/media-enc` is not encrypted, so the mount can't read it). The VM mounts are read-only; from the VM, write with the `gdrive-rw` override, e.g. `rclone copy "<local folder>" "media-crypt,remote='gdrive-rw:qualiadept_stream/media-enc':Movies/Title (Year)"`. For the Private library use [`scripts/upload-vault.ps1`](scripts/upload-vault.ps1) (it also fixes faststart).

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

These play as before (through ffmpeg) and are skipped by the conversion:
- **Drawn Together (2026)**: the 4.5 GB remux upload hung for more than an hour (Google Drive), skipped by hand on 30 Dec 2026.
- **Alphablocks (2010) S02E02 "In"** and **S02E06 "Cat"**: the source's duration tag is wrong (652 s vs 306 s, 358 s vs 306 s), so the MP4 fails the duration check.

---

## Oracle VM Configs

Ready-to-use backend config files are in `oracle-vm/`:
- `oracle-vm/docker-compose.yml` — Jellyfin + Caddy (auto HTTPS)
- `oracle-vm/Caddyfile` — Reverse proxy for `media.qualiadept.eu`
- `oracle-vm/rclone-gdrive.service` — Systemd service mounting Google Drive read-only with a 70 GB local SSD cache (48 h max age)
- `oracle-vm/rclone-media-enc.service` and `oracle-vm/rclone-vault.service` — Systemd services mounting the encrypted `media-crypt:` (Movies & Shows, `/mnt/media-enc`) and `vault:` (`/mnt/vault`) remotes read-only, without a VFS cache. Copies of the VM units: they go in `/etc/systemd/system/`, then `sudo systemctl daemon-reload`
- `oracle-vm/convert-library.sh` — One-time MKV → MP4 library conversion (see **Adding Movies & Series**, section 5c)
- `oracle-vm/run-convert.sh` and `oracle-vm/convert-status.sh` — VM helpers that start the conversion in the background with the working settings and show its progress; copy them to `~/` on the VM
