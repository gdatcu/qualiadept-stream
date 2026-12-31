#!/usr/bin/env bash
# One-time library conversion: MKV titles -> browser-ready MP4 (H.264 + AAC, +faststart), so
# Jellyfin can Direct Play them instead of starting ffmpeg for every play and every seek.
#
# Why (measured 29 Dec 2026): an MPEG-2 MKV took ~11.6 s to its first video segment and ~10.9 s
# per seek. Encoding itself ran at 4-6.5x real time; ~9 s went to ffmpeg opening and probing the
# file over the Google Drive mount. A Direct Play MP4 started in ~1.3-1.5 s. Every MKV goes through
# ffmpeg (even H.264 ones are remuxed to HLS), so all MKVs are converted:
#   - MPEG-2 / other video  -> re-encoded with libx264 (deinterlaced when the source is interlaced)
#   - H.264 video           -> copied as is (remux only, fast)
#   - audio                 -> AAC copied as is, anything else (AC3, E-AC3, DTS, MP3) -> AAC stereo
#   - text subtitles        -> saved next to the MP4 as .srt sidecars (Jellyfin picks them up)
#   - bitmap subtitles      -> (DVD/PGS) can't go into MP4: the title is skipped unless
#                              BITMAP_SUBS=drop (then the original MKV still keeps them, see below)
#
# Safe by design:
#   - reads through the read-only Jellyfin mount, writes only to a local work folder;
#   - verifies every MP4 with ffprobe (duration, video codec, audio track count) before uploading;
#   - never deletes: the original MKV is MOVED on the remote to _replaced-mkv/<same path>, outside
#     the Movies/ and Shows/ libraries. `undo` moves originals back and removes the MP4s.
#   - resumable: finished titles are recorded in $WORK/state.tsv and skipped on the next run.
#   - one bad title doesn't stop the run: an ffmpeg error or a failed check of the MP4 (duration,
#     video codec, audio tracks) is recorded in $WORK/failed.tsv (its ffmpeg log is kept in
#     $WORK/failed-logs/), nothing is uploaded for it, and the run goes on with the next title.
#     Later runs skip those titles until RETRY_FAILED=1. After MAX_FAILURES failures in a row the
#     run stops, because then the cause is rarely the files. Drive/rclone errors (for example 429)
#     and a full disk still stop the run at once.
#
# Before the first run, check in Jellyfin (Dashboard > Libraries) that the library folders are
# /media-enc/Movies and /media-enc/Shows, not /media-enc itself, so _replaced-mkv/ stays hidden.
# Once: sudo mkdir -p /opt/streaming/jellyfin/cache/convert && sudo chown ubuntu: /opt/streaming/jellyfin/cache/convert
#
# Usage (on the VM, as ubuntu with docker access, in tmux/screen because a full run takes hours):
#   export MEDIA_REMOTE=media-enc:          # the rclone crypt remote mounted at /mnt/media-enc
#   bash convert-library.sh plan             # what would happen to every MKV, changes nothing
#   bash convert-library.sh convert "Movies/Blotto (1930)"   # pilot: one folder or file
#   bash convert-library.sh convert          # everything (resumable)
#   bash convert-library.sh undo "Movies/Blotto (1930)"      # put the original back
# Then run "Scan All Libraries" in Jellyfin (Dashboard > Libraries), or set JELLYFIN_API_KEY to
# have the script start the scan at the end.
#
# Settings (environment variables):
#   MEDIA_REMOTE   rclone remote behind /mnt/media-enc, e.g. "media-enc:" (required)
#   MOUNT          host mount point            (default /mnt/media-enc)
#   CONTAINER_IN   same folder inside Jellyfin (default /media-enc)
#   WORK           host work folder, must be the Jellyfin /cache bind (default /opt/streaming/jellyfin/cache/convert)
#   CRF / PRESET   x264 quality and speed      (default 19 / medium: DVD sources at ~2.5-3x real time)
#   THREADS        ffmpeg threads              (default 3, leaves a core for Jellyfin)
#   BITMAP_SUBS    skip | drop                 (default skip)
#   RETRY_FAILED   1 = convert titles listed in $WORK/failed.tsv again (default 0: skip them)
#   MAX_FAILURES   stop after this many failed titles in a row (default 3)
#   TRUST_STREAM_DURATION  1 = check the MP4 against where the source's video and audio really end
#                  (their last packet), not the container's duration tag; for complete files whose
#                  tag is wrong (default 0: check against the tag)
#   JELLYFIN_API_KEY  optional, starts a library scan when done
set -euo pipefail

CMD="${1:-}"; SCOPE="${2:-}"
MEDIA_REMOTE="${MEDIA_REMOTE:-}"
MOUNT="${MOUNT:-/mnt/media-enc}"
CONTAINER_IN="${CONTAINER_IN:-/media-enc}"
WORK="${WORK:-/opt/streaming/jellyfin/cache/convert}"
CONTAINER_WORK="/cache/convert"
CRF="${CRF:-19}"; PRESET="${PRESET:-medium}"; THREADS="${THREADS:-3}"
BITMAP_SUBS="${BITMAP_SUBS:-skip}"
RETRY_FAILED="${RETRY_FAILED:-0}"; MAX_FAILURES="${MAX_FAILURES:-3}"
TRUST_STREAM_DURATION="${TRUST_STREAM_DURATION:-0}"
REPLACED_DIR="_replaced-mkv"
FFMPEG=(docker exec jellyfin nice -n 10 /usr/lib/jellyfin-ffmpeg/ffmpeg -hide_banner -nostdin -y)
FFPROBE=(docker exec jellyfin /usr/lib/jellyfin-ffmpeg/ffprobe -v error -print_format json)
FFPROBE_PKT=(docker exec jellyfin /usr/lib/jellyfin-ffmpeg/ffprobe -v error -show_entries packet=pts_time -of csv=p=0)

die() { echo "ERROR: $*" >&2; exit 1; }
log() { echo "[$(date '+%F %T')] $*"; }
# Exact first-column match in state.tsv (paths contain spaces, brackets and dots)
# (the path goes through ENVIRON, not awk -v, so backslashes in file names are not interpreted)
is_done() { R="$1" awk -F'\t' '$1 == ENVIRON["R"] { found = 1 } END { exit !found }' "$WORK/state.tsv"; }
forget() { R="$1" awk -F'\t' '$1 != ENVIRON["R"]' "$WORK/state.tsv" > "$WORK/state.tmp" && mv "$WORK/state.tmp" "$WORK/state.tsv"; }
# failed.tsv (path, reason, time): titles that failed; later runs skip them unless RETRY_FAILED=1
is_failed() { R="$1" awk -F'\t' '$1 == ENVIRON["R"] { found = 1 } END { exit !found }' "$WORK/failed.tsv"; }
forget_failed() { R="$1" awk -F'\t' '$1 != ENVIRON["R"]' "$WORK/failed.tsv" > "$WORK/failed.tmp" && mv "$WORK/failed.tmp" "$WORK/failed.tsv"; }
# One title failed: record it (with its ffmpeg log) and go on; stop only after MAX_FAILURES in a row.
# Callers write: || { fail_title "$rel" "<reason>" "<log>"; continue; }
fail_title() {
  local rel="$1" reason="${2//[$'\t\n']/ }" logf="${3:-}"
  TOTAL_FAILED=$((TOTAL_FAILED + 1)); FAILED_IN_A_ROW=$((FAILED_IN_A_ROW + 1))
  log "FAILED, skipped (the run goes on): $reason: $rel"
  forget_failed "$rel"
  printf '%s\t%s\t%s\n' "$rel" "$reason" "$(date -Is)" >> "$WORK/failed.tsv"
  if [ -n "$logf" ] && [ -s "$logf" ]; then
    mkdir -p "$WORK/failed-logs"
    cp "$logf" "$WORK/failed-logs/$(printf '%s' "$rel" | tr -c 'A-Za-z0-9._-' '_').log"
  fi
  [ "$FAILED_IN_A_ROW" -lt "$MAX_FAILURES" ] \
    || die "$FAILED_IN_A_ROW titles failed in a row (MAX_FAILURES=$MAX_FAILURES), so the cause is probably not the files: see $WORK/failed.tsv"
}
# Where one stream of a file really ends: its largest packet timestamp, in seconds (0 when there is
# none). Used with TRUST_STREAM_DURATION=1; never fails, so set -e can't stop the run here.
last_pts() {
  { "${FFPROBE_PKT[@]}" -select_streams "$1" "$2" 2>/dev/null || true; } \
    | awk -F, '$1 != "" && $1 != "N/A" && $1 + 0 > m { m = $1 + 0 } END { printf "%.3f", m + 0 }'
}
# The main video stream: the first video stream that is not embedded cover art
MAIN_VIDEO='[.streams[]|select(.codec_type=="video" and (.disposition.attached_pic//0)==0)][0]'

case "$CMD" in plan|convert|undo) ;; *) sed -n '2,/^set -euo pipefail$/{/^set -euo pipefail$/!p}' "$0"; exit 2 ;; esac
case "$MAX_FAILURES" in ''|*[!0-9]*|0*) die "MAX_FAILURES must be a whole number above 0, without leading zeros" ;; esac
case "$TRUST_STREAM_DURATION" in 0|1) ;; *) die "TRUST_STREAM_DURATION must be 0 or 1" ;; esac
[ -n "$MEDIA_REMOTE" ] || die "set MEDIA_REMOTE (see: rclone listremotes; it is the remote mounted at $MOUNT)"
case "$MEDIA_REMOTE" in *:) ;; *) MEDIA_REMOTE="${MEDIA_REMOTE}:" ;; esac
command -v rclone >/dev/null || die "rclone not found"
command -v jq >/dev/null || die "jq not found (sudo apt-get install -y jq)"
docker ps >/dev/null 2>&1 || die "this user can't run docker: add it to the docker group (rclone.conf is per user, so don't use sudo)"
docker exec jellyfin test -x /usr/lib/jellyfin-ffmpeg/ffmpeg || die "jellyfin container or its ffmpeg not found"
mountpoint -q "$MOUNT" || die "$MOUNT is not mounted"
case "$WORK" in ""|/) die "WORK must be a dedicated folder, not '$WORK'" ;; esac
mkdir -p "$WORK"; touch "$WORK/state.tsv" "$WORK/failed.tsv"
docker exec jellyfin test -d "$CONTAINER_WORK" || die "$WORK is not visible as $CONTAINER_WORK inside the container"

# ---------------------------------------------------------------------------------------- undo
if [ "$CMD" = undo ]; then
  [ -n "$SCOPE" ] || die "undo needs a folder or file, e.g. undo \"Movies/Blotto (1930)\""
  shopt -s nocasematch
  rclone lsf -R --files-only --ignore-case --include '*.mkv' "${MEDIA_REMOTE}${REPLACED_DIR}/${SCOPE}" | while IFS= read -r f; do
    if [[ "$SCOPE" == *.mkv ]]; then rel="$SCOPE"; else rel="${SCOPE%/}/$f"; fi
    log "restore $rel"
    rclone moveto "${MEDIA_REMOTE}${REPLACED_DIR}/$rel" "${MEDIA_REMOTE}$rel"
    rclone deletefile "${MEDIA_REMOTE}${rel%.*}.mp4" 2>/dev/null || true
    forget "$rel"
  done
  log "undo done (sidecar .srt files were left in place; Jellyfin uses them for the MKV too)"
  exit 0
fi

# ------------------------------------------------------------------------------- list the MKVs
mapfile -t FILES < <(cd "$MOUNT" && find "${SCOPE:-.}" -type f -iname '*.mkv' -not -path "./${REPLACED_DIR}/*" | sed 's#^\./##' | sort)
[ "${#FILES[@]}" -gt 0 ] || die "no .mkv files under $MOUNT/${SCOPE:-}"
log "${#FILES[@]} MKV file(s) found under $MOUNT/${SCOPE:-}"

TOTAL_REENCODE_S=0; TOTAL_REMUX=0; TOTAL_SKIP=0; TOTAL_DONE=0
TOTAL_FAILED=0; TOTAL_PREV_FAILED=0; FAILED_IN_A_ROW=0

for rel in "${FILES[@]}"; do
  if is_done "$rel"; then TOTAL_DONE=$((TOTAL_DONE + 1)); continue; fi
  if [ "$CMD" = convert ] && [ "$RETRY_FAILED" != 1 ] && is_failed "$rel"; then
    TOTAL_PREV_FAILED=$((TOTAL_PREV_FAILED + 1)); continue
  fi
  probe="$("${FFPROBE[@]}" -show_streams -show_format "$CONTAINER_IN/$rel")" || { log "SKIP (ffprobe failed): $rel"; TOTAL_SKIP=$((TOTAL_SKIP + 1)); continue; }
  vcodec="$(jq -r "$MAIN_VIDEO.codec_name // \"none\"" <<<"$probe")"
  vindex="$(jq -r "$MAIN_VIDEO.index // \"\"" <<<"$probe")"
  pixfmt="$(jq -r "$MAIN_VIDEO.pix_fmt // \"\"" <<<"$probe")"
  field="$(jq -r "$MAIN_VIDEO.field_order // \"progressive\"" <<<"$probe")"
  duration="$(jq -r '.format.duration // "0"' <<<"$probe")"
  n_audio="$(jq '[.streams[]|select(.codec_type=="audio")]|length' <<<"$probe")"
  bitmap="$(jq -r '[.streams[]|select(.codec_type=="subtitle" and (.codec_name=="dvd_subtitle" or .codec_name=="hdmv_pgs_subtitle" or .codec_name=="dvb_subtitle"))]|length' <<<"$probe")"

  if [ "$vcodec" = none ] || [ -z "$vindex" ]; then log "SKIP (no video): $rel"; TOTAL_SKIP=$((TOTAL_SKIP + 1)); continue; fi
  if [ "$bitmap" -gt 0 ] && [ "$BITMAP_SUBS" != drop ]; then
    log "SKIP ($bitmap bitmap subtitle track(s); BITMAP_SUBS=drop converts anyway): $rel"; TOTAL_SKIP=$((TOTAL_SKIP + 1)); continue
  fi

  if [ "$vcodec" = h264 ] && [ "$pixfmt" = yuv420p ]; then
    mode=remux; vargs=(-c:v copy); TOTAL_REMUX=$((TOTAL_REMUX + 1))
  else
    mode=reencode
    vf="format=yuv420p"
    case "$field" in tt|bb|tb|bt) vf="bwdif=mode=send_frame:parity=auto:deint=all,$vf" ;; esac
    vargs=(-c:v libx264 -preset "$PRESET" -crf "$CRF" -profile:v high -level 4.1 -vf "$vf")
    TOTAL_REENCODE_S=$(awk -v a="$TOTAL_REENCODE_S" -v b="$duration" 'BEGIN{printf "%d", a+b}')
  fi

  # Audio: copy AAC, convert everything else to AAC stereo; keep every track and its language
  aargs=(); i=0
  # Only the first audio track is default (clear any other default flag from the source)
  if [ "$n_audio" -gt 0 ]; then aargs+=(-disposition:a 0 -disposition:a:0 default); fi
  while IFS= read -r acodec; do
    if [ "$acodec" = aac ]; then aargs+=("-c:a:$i" copy); else aargs+=("-c:a:$i" aac "-b:a:$i" 192k "-ac:a:$i" 2); fi
    i=$((i + 1))
  done < <(jq -r '.streams[]|select(.codec_type=="audio")|.codec_name' <<<"$probe")

  if [ "$CMD" = plan ]; then
    printf '%-9s %-11s %-12s %s audio, %s bitmap subs, %6.1f min  %s\n' "$mode" "$vcodec" "$field" "$n_audio" "$bitmap" \
      "$(awk -v d="$duration" 'BEGIN{print d/60}')" "$rel"
    continue
  fi

  # ---------------------------------------------------------------------------- convert one title
  free_kb="$(df --output=avail -k "$WORK" | tail -1)"
  src_kb="$(( $(stat -c %s "$MOUNT/$rel") / 1024 ))"
  [ "$free_kb" -gt $((src_kb * 2 + 10485760)) ] || die "not enough free space in $WORK for $rel"

  base="$(basename "${rel%.*}")"; job="$WORK/job"; rm -rf "$job"; mkdir -p "$job"
  log "$mode ($vcodec, $field): $rel"
  start=$SECONDS
  "${FFMPEG[@]}" -i "$CONTAINER_IN/$rel" -map "0:$vindex" -map '0:a?' -map_metadata 0 -map_chapters 0 \
    "${vargs[@]}" "${aargs[@]}" -threads "$THREADS" \
    -movflags +faststart -max_muxing_queue_size 4096 -f mp4 "$CONTAINER_WORK/job/out.mp4" \
    > "$job/ffmpeg.log" 2>&1 || { tail -20 "$job/ffmpeg.log"; fail_title "$rel" "ffmpeg failed" "$job/ffmpeg.log"; continue; }

  # Text subtitles -> .srt sidecars named <title>.<lang>[.forced].srt
  si=0
  while IFS=$'\t' read -r scodec slang sforced; do
    case "$scodec" in subrip|srt|ass|ssa|mov_text|webvtt|text)
      suffix="${slang:-und}"; [ "$sforced" = 1 ] && suffix="$suffix.forced"
      [ -e "$job/$base.$suffix.srt" ] && suffix="$suffix.$si"
      "${FFMPEG[@]}" -i "$CONTAINER_IN/$rel" -map "0:s:$si" -c:s srt "$CONTAINER_WORK/job/$base.$suffix.srt" >> "$job/ffmpeg.log" 2>&1 \
        || log "  WARN: subtitle $si not extracted" ;;
    esac
    si=$((si + 1))
  done < <(jq -r '.streams[]|select(.codec_type=="subtitle")|[.codec_name, (.tags.language // "und"), ((.disposition.forced // 0)|tostring)]|@tsv' <<<"$probe")

  # Verify before touching the remote
  out="$("${FFPROBE[@]}" -show_streams -show_format "$CONTAINER_WORK/job/out.mp4")" \
    || { fail_title "$rel" "ffprobe of the MP4 failed (nothing uploaded)" "$job/ffmpeg.log"; continue; }
  out_v="$(jq -r "$MAIN_VIDEO.codec_name // \"none\"" <<<"$out")"
  out_a="$(jq '[.streams[]|select(.codec_type=="audio")]|length' <<<"$out")"
  out_d="$(jq -r '.format.duration // "0"' <<<"$out")"
  if [ "$TRUST_STREAM_DURATION" = 1 ]; then
    # A complete file can carry a wrong duration tag (two Alphablocks episodes said 652 s and 358 s,
    # but picture and sound both end at 306 s): check the MP4 against where the source really ends
    real_d="$(awk -v v="$(last_pts "$vindex" "$CONTAINER_IN/$rel")" -v a="$(last_pts a:0 "$CONTAINER_IN/$rel")" \
      'BEGIN { m = (v + 0 > a + 0) ? v + 0 : a + 0; printf "%.3f", m }')"
    if awk -v r="$real_d" 'BEGIN { exit !(r > 0) }'; then
      awk -v a="$duration" -v b="$real_d" 'BEGIN{d=a-b; if (d<0) d=-d; exit !(d <= 2 || d <= a*0.005)}' \
        || log "  real length $real_d s (container tag $duration s): checking the MP4 against the real length"
      duration="$real_d"
    fi
  fi
  awk -v a="$duration" -v b="$out_d" 'BEGIN{d=a-b; if (d<0) d=-d; exit !(a > 0 && (d <= 2 || d <= a*0.005))}' \
    || { fail_title "$rel" "duration mismatch: source $duration s, MP4 $out_d s (nothing uploaded)" "$job/ffmpeg.log"; continue; }
  [ "$out_v" = h264 ] || { fail_title "$rel" "MP4 video is $out_v, expected h264 (nothing uploaded)" "$job/ffmpeg.log"; continue; }
  [ "$out_a" = "$n_audio" ] \
    || { fail_title "$rel" "MP4 has $out_a audio tracks, source has $n_audio (nothing uploaded)" "$job/ffmpeg.log"; continue; }

  # Upload next to the original, then move the original out of the library (never deleted)
  dir="$(dirname "$rel")"
  rclone copyto "$job/out.mp4" "${MEDIA_REMOTE}${rel%.*}.mp4"
  for srt in "$job"/*.srt; do
    if [ -e "$srt" ]; then rclone copyto "$srt" "${MEDIA_REMOTE}${dir}/$(basename "$srt")"; fi
  done
  rclone moveto "${MEDIA_REMOTE}$rel" "${MEDIA_REMOTE}${REPLACED_DIR}/$rel"
  printf '%s\t%s\t%s\t%ss\t%s\n' "$rel" "$mode" "$(date -Is)" "$((SECONDS - start))" \
    "$(( $(stat -c %s "$job/out.mp4") / 1048576 )) MB" >> "$WORK/state.tsv"
  log "  done in $((SECONDS - start)) s, $(( $(stat -c %s "$job/out.mp4") / 1048576 )) MB (source $((src_kb / 1024)) MB)"
  FAILED_IN_A_ROW=0
  if is_failed "$rel"; then forget_failed "$rel"; fi
  rm -rf "$job"
done

if [ "$CMD" = plan ]; then
  echo
  echo "Summary: $TOTAL_REMUX remux, $(awk -v s="$TOTAL_REENCODE_S" 'BEGIN{printf "%.1f", s/3600}') h to re-encode," \
    "$TOTAL_SKIP skipped, $TOTAL_DONE already done. At PRESET=medium expect roughly 1 h of work per 2.5-3 h of DVD video."
  exit 0
fi

if [ "$TOTAL_FAILED" -gt 0 ] || [ "$TOTAL_PREV_FAILED" -gt 0 ]; then
  log "$TOTAL_FAILED title(s) failed in this run, $TOTAL_PREV_FAILED skipped because they failed before:" \
    "see $WORK/failed.tsv (they stay MKV; RETRY_FAILED=1 tries them again)"
fi
log "finished: see $WORK/state.tsv. Jellyfin sees the new files after the mount's next change poll."
if [ -n "${JELLYFIN_API_KEY:-}" ]; then
  # Header read from stdin, so the key never shows up in the process list
  printf 'Authorization: MediaBrowser Token="%s"\n' "$JELLYFIN_API_KEY" \
    | curl -fsS -X POST -H @- http://127.0.0.1:8096/Library/Refresh \
    && log "Jellyfin library scan started"
else
  log "now run Dashboard > Libraries > Scan All Libraries in Jellyfin"
fi
