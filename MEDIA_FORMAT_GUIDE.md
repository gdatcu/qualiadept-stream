# Ghid Complet de Formate & Optimizare Media — Qualiadept Stream

Acest document este lista oficială de verificare pentru toate filmele, serialele și clipurile personale încărcate în **Qualiadept Stream** (`stream.qualiadept.eu` / `media.qualiadept.eu`). Respectarea acestui ghid garantează **pornire în sub 1 secundă (`DirectPlay`)**, **derulare instantanee din Google Drive (`rclone`)** și **0% consum CPU** pe serverul Oracle Cloud ARM64.

> [!IMPORTANT]
> Pentru bibliotecile **Movies** și **Shows** regulile scurte (ce se urcă așa cum e, ce se convertește și cum, denumiri, conversia pe VM) sunt în [`README.md`](README.md#adding-movies--series-media-format), secțiunea **Adding Movies & Series (Media Format)**. Acolo unde diferă, regula din README se aplică: biblioteca păstrează doar **H.264 8-bit + AAC în `.mp4`**, iar un `.mkv` (chiar și H.264) trece prin ffmpeg la fiecare pornire și derulare (măsurat: ~11.6 s pornire, ~10.9 s derulare, față de 1.1 s / 2.2 s după conversie).

---

## 1. „Standardul de Aur” (Recomandarea #1 pentru orice upload)

Fișierele care respectă această combinație rulează **100% `DirectPlay` nativ** pe toate dispozitivele familiei simultan (**Android APK, Chrome/Safari pe telefon, PC/Mac, Chromecast și Samsung Smart TV Tizen QLED**), fără nicio transcodare pe server:

| Componentă | Specificația Ideală („Gold Standard”) | De ce contează |
| :--- | :--- | :--- |
| **Extensie / Container** | **`.mp4`** *(sau `.m4v`)* cu **`faststart`** | Indexul `moov` la începutul fișierului permite redarea de la primul request HTTP `Range`, fără salturi la finalul fișierului în Google Drive. |
| **Codec Video** | **`H.264` (`AVC` / `x264`)**, `High@L4.1`, **8-bit (`yuv420p`)**, SDR | Decodat hardware pe absolut toate telefoanele, browserele și televizoarele. |
| **Rezoluție & Bitrate** | **1080p** @ **`4 – 12 Mbps`** *(sau **720p** @ **`2.5 – 6 Mbps`**)* | Echilibru optim între claritate vizuală și încărcare instantă pe 4G/5G și Wi-Fi. |
| **Keyframes (GOP)** | La fiecare **`2 – 4 secunde`** (`48 – 96` cadre) | Permite `Resume` și derulare precisă fără timpi morți sau segmente HLS goale. |
| **Codec Audio** | **`AAC-LC` Stereo (`2.0`)**, `192 – 256 kbps`, `48 kHz` | Singurul codec audio universal în HTML5 `<video>` pe toate browserele și TV-urile. |
| **Subtitrări** | **`.srt`** sau **`.vtt`** extern *(ex. `Film (2024).ro.srt`)* | Pre-încărcat în paralel în câteva milisecunde; `0% CPU` și zero citiri suplimentare din fișierul video. |

> [!TIP]
> Scriptul [`scripts/upload-vault.ps1`](scripts/upload-vault.ps1) verifică automat toate fișierele `.mp4`, `.m4v` și `.mov` înainte de criptarea și urcarea în `vault:` și mută fără pierderi indexul `moov` la începutul fișierului (`ffmpeg -c copy -movflags +faststart`).

---

## 2. Matricea Completă de Compatibilitate și Performanță

### A. Containere (Extensii de fișiere)

| Nivel | Extensii | Mod de redare în platformă | Impact Server (Oracle ARM64) |
| :--- | :--- | :--- | :--- |
| **Nivel 1 — Ideal** | **`.mp4`**, **`.m4v`**, **`.webm`** | **`DirectPlay`** (citire directă HTTP `Range` prin Caddy) | **0% CPU** · Pornire < 1s |
| **Nivel 2 — Foarte bun** | **`.mkv`**, **`.mov`** | **`DirectStream`** (`-c:v copy` remux lossless în segmente HLS de 6s) | **2 – 5% CPU** · Calitate video 100% identică cu originalul |
| **Nivel 3 — De evitat** | **`.avi`**, **`.wmv`**, **`.flv`**, **`.mpg`**, **`.vob`**, **`.ts`**, **`.iso`** | **`Transcode` complet** (re-encodare video + audio în timp real) | **70 – 100% CPU** · Pornire mai lentă la seek |

---

### B. Codecuri Video

| Nivel | Codec Video | Compatibilitate Dispozitive | Recomandare |
| :--- | :--- | :--- | :--- |
| **Nivel 1 — Universal** | **`H.264` (`AVC`) 8-bit (`yuv420p`)** | **100%** (Android, iOS, Chrome, Edge, Chromecast, Samsung TV) | **Alegerea standard** pentru filme și seriale 720p / 1080p. |
| **Nivel 2 — Modern (4K / TV)** | **`HEVC` (`H.265` / `x265`)**, **`VP9`**, **`AV1`** | Redare directă fără transcodare pe **Samsung QLED TV, iPhone/Mac și telefoane Android noi** (`fMP4` / hardware MSE). Pe browsere PC fără suport HEVC sau Chromecast vechi intră în transcodare CPU. | Excelent pentru **filme 4K HDR10** vizionate pe TV sau telefoane moderne. *(Pentru `.mp4` HEVC, preferă tag-ul `hvc1` în loc de `hev1`).* |
| **Nivel 3 — De evitat** | **`MPEG-4` (`Xvid`/`DivX`)**, **`MPEG-2`**, **`VC-1`**, **`H.264 10-bit` (`Hi10P`)**, **`Dolby Vision Profile 5`** | Nesuportate nativ în playerele web HTML5/MSE. | **Evită la upload** — forțează transcodare CPU permanentă. *(Pentru HDR, alege **HDR10** sau **Dolby Vision Profile 8.1** cu fallback HDR10, nu Profile 5 pur).* |

---

### C. Codecuri Audio

| Nivel | Codec Audio | Comportament în Qualiadept Stream |
| :--- | :--- | :--- |
| **Nivel 1 — Ideal** | **`AAC` (`2.0` Stereo)**, **`MP3`**, **`Opus`** | **`DirectPlay` pur** pe toate dispozitivele, fără remux. |
| **Nivel 2 — Bun** | **`EAC3` (`Dolby Digital Plus` 5.1)**, **`AC3` (`Dolby Digital` 5.1)**, **`FLAC`** | Video rămâne neatins (`-c:v copy`), iar Jellyfin convertește doar pista audio în `AAC Stereo` (`~3–5% CPU`). Foarte eficient în `.mkv`. |
| **Nivel 3 — Greu pe Cloud** | **`TrueHD` (`7.1 Atmos`)**, **`DTS-HD MA`**, **`DTS`**, **`PCM`** | Bitrate audio foarte mare (`4 – 8 Mbps` doar sunetul) + necesită mereu conversie audio și lărgime de bandă suplimentară din Google Drive. |

> [!IMPORTANT]
> Dacă un fișier are mai multe piste audio (ex. Dublat + Original), setează pista cea mai folosită ca **`Default`** în container: `DirectPlay` se activează automat atunci când utilizatorul ascultă pista implicită.

---

### D. Subtitrări

| Nivel | Format Subtitrare | Impact asupra serverului și pornirii |
| :--- | :--- | :--- |
| **Nivel 1 — Ideal** | **`.srt` extern** sau **`.vtt` extern** | **0% CPU · 0 ms întârziere.** Descărcat direct ca text WebVTT fără a atinge fișierul video din cloud. |
| **Nivel 2 — Bun** | **`SRT` / `ASS` / `SSA` încapsulat în `.mkv`/`.mp4`** | **0% CPU video**, dar la prima redare Jellyfin demuxează pista text din fișierul stocat pe Google Drive. |
| **Nivel 3 — De evitat absolut** | **`PGS` (`pgssub` Blu-ray)**, **`VobSub` (`dvdsub` / `.idx`+`.sub`)** | **100% CPU (`Burn-In`)!** Fiind imagini bitmap și nu text, activarea lor obligă FFmpeg să deseneze fiecare replică direct în cadrele video și să re-encodeze tot filmul. |

---

## 3. Ținte de Bitrate și Dimensiune pentru Google Drive (`rclone`)

| Tip Conținut | Rezoluție | Bitrate Recomandat | Dimensiune orientativă |
| :--- | :--- | :--- | :--- |
| **Seriale / Desene / Clipuri** | `720p` / `1080p` | **`2.5 – 8 Mbps`** | `400 MB – 1.8 GB` / episod (45 min) |
| **Filme Lungmetraj HD** | `1080p` | **`5 – 12 Mbps`** | `2.5 GB – 8 GB` / film (2 ore) |
| **Filme Cinema 4K (TV)** | `2160p (4K HEVC)` | **`14 – 25 Mbps`** | `10 GB – 22 GB` / film (2 ore) |

> [!WARNING]
> Evită urcarea fișierelor **Blu-ray Remux brute de `50 – 90 GB` (`60 – 90 Mbps`)**: conțin aproape întotdeauna audio `TrueHD`/`DTS-HD` și subtitrări `PGS`, depășesc viteza conexiunilor mobile 4G/5G și consumă rapid cota de citire Google Drive la derulare.

---

## 4. Denumirea Corectă a Fișierelor (pentru Poster, Subtitrări și „Up Next” în Seriale)

Respectarea structurii de mai jos asigură ordinea exactă a episoadelor și potrivirea automată a subtitrărilor în română:

```text
Movies/
└── Dune Part Two (2024)/
    ├── Dune Part Two (2024).mp4
    ├── Dune Part Two (2024).ro.srt
    └── Dune Part Two (2024).en.srt

Shows/
└── Severance (2022)/
    ├── Season 01/
    │   ├── Severance - S01E01.mp4
    │   ├── Severance - S01E01.ro.srt
    │   ├── Severance - S01E02.mp4
    │   └── Severance - S01E02.ro.srt
    └── Season 02/
        └── Severance - S02E01.mp4
```

---

## 5. Checklist & Comenzi Rapide înainte de Upload (Windows PowerShell)

### Checklist în 5 puncte
- [ ] Extensia este **`.mp4`** (ideal) sau **`.mkv`**?
- [ ] Video este **`h264` (`yuv420p`)** (sau `hevc` pentru 4K)?
- [ ] Audio principal este **`aac` (2 canale)** (sau cel mult `eac3`/`ac3` în `.mkv`)?
- [ ] Bitrate-ul total este sub **`15 Mbps`** pentru 1080p (sau sub **`25 Mbps`** pentru 4K)?
- [ ] Subtitrarea este **`.srt`** (fără dependență de `pgssub` / `dvdsub`)?

---

### A. Inspectează instant orice fișier cu `ffprobe`
```powershell
ffprobe -v error -show_entries format=format_name,bit_rate:stream=index,codec_type,codec_name,profile,pix_fmt,width,height,channels -of default=noprint_wrappers=1 "C:\cale\catre\fisier.mkv"
```

### B. Conversie ultra-rapidă `.mkv` (cu `H.264` + `AC3`/`DTS`) → `.mp4` Gold Standard *(~20 secunde, fără pierdere de calitate video!)*
Păstrează imaginea originală bit-cu-bit (`-c:v copy`), convertește sunetul în `AAC Stereo` și mută indexul `moov` la început:
```powershell
ffmpeg -i "input.mkv" -map 0:v:0 -map 0:a:0 -c:v copy -c:a aac -ac 2 -b:a 192k -movflags +faststart "output.mp4"
```

### C. Extrage subtitrarea internă din `.mkv` într-un `.ro.srt` extern
```powershell
ffmpeg -i "input.mkv" -map 0:s:0 "output.ro.srt"
```

### D. Re-encodare completă în `.mp4` Gold Standard *(pentru `.avi`, `Xvid`, `MPEG-2` sau MP4-uri vechi cu GOP rar)*
Generează un `.mp4` curat, cu keyframe fix la fiecare 2 secunde (`-g 48`) și `faststart`:
```powershell
ffmpeg -i "vechi.avi" -map 0:v:0 -map 0:a:0 -c:v libx264 -preset slow -crf 20 -pix_fmt yuv420p -profile:v high -level 4.1 -g 48 -keyint_min 48 -sc_threshold 0 -c:a aac -ac 2 -b:a 192k -movflags +faststart "optimizat.mp4"
```

### E. Urcare automată în Vault (cu verificare `faststart` + scanare Jellyfin)
```powershell
.\scripts\upload-vault.ps1 "C:\cale\catre\fisier-sau-folder" -VideosOnly
```
