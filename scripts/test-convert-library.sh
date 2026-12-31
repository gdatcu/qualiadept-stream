#!/usr/bin/env bash
# Tests oracle-vm/convert-library.sh without the VM: docker (Jellyfin's ffmpeg/ffprobe), rclone,
# mountpoint and df are replaced by stubs, so nothing is converted, uploaded or moved.
# Checks that a title that fails (ffmpeg error, duration mismatch) is recorded in failed.tsv and
# skipped while the run goes on, that later runs skip it, that RETRY_FAILED=1 tries it again and a
# success clears it, that MAX_FAILURES failures in a row stop the run, that a bad MAX_FAILURES
# (0, 00) is refused, that a manual `skipped` row in state.tsv is honoured, that running the
# script without a command prints its help text, and that TRUST_STREAM_DURATION=1 converts a
# complete file whose container duration tag is wrong (by default it still fails the check).
#   bash scripts/test-convert-library.sh        (needs bash, jq, GNU coreutils)
set -uo pipefail
cd "$(git rev-parse --show-toplevel)" || exit 2
command -v jq > /dev/null || { echo "FAIL: jq is not installed (sudo apt-get install -y jq)"; exit 1; }

T="$(mktemp -d)"; trap 'rm -rf "$T"' EXIT
MNT="$T/mnt"; WRK="$T/work"; BIN="$T/bin"; CALLS="$T/calls.log"
mkdir -p "$MNT/Shows/Show (2010)/Season 01" "$WRK" "$BIN"
for n in "E01 good" "E02 badlen" "E03 ffmpegfail" "E04 good"; do
  head -c 4096 /dev/zero > "$MNT/Shows/Show (2010)/Season 01/$n.mkv"
done

# docker ps / docker exec jellyfin <command>; /media-enc and /cache/convert map to the test folders
cat > "$BIN/docker" << 'EOF'
#!/usr/bin/env bash
[ "$1" = ps ] && exit 0
[ "$1" = exec ] || exit 1
shift 2
map() { local p="$1"; p="${p/#\/media-enc/$FAKE_MOUNT}"; p="${p/#\/cache\/convert/$FAKE_WORK}"; printf '%s' "$p"; }
case "$1" in
  test) if [ "$2" = -x ]; then exit 0; fi; [ -d "$(map "$3")" ]; exit ;;
  nice) shift 3 ;;
esac
last="${!#}"
case "$1" in
  */ffprobe)
    # Packet timestamps (TRUST_STREAM_DURATION=1): the *badlen* files really end at 300 s
    case " $* " in *" packet=pts_time "*)
      case "$last" in
        *badlen*) printf '0.000000\nN/A\n150.000000\n%s\n' "${FAKE_BADLEN_REAL:-300.000000}" ;;
        *) printf '0.000000\n300.000000\n' ;;
      esac
      exit 0 ;;
    esac
    case "$last" in
      /cache/convert/*) d=300 ;;
      *badlen*) d="${FAKE_BADLEN_DURATION:-652}" ;;
      *) d=300 ;;
    esac
    printf '{"streams":[{"index":0,"codec_type":"video","codec_name":"h264","pix_fmt":"yuv420p"},'
    printf '{"index":1,"codec_type":"audio","codec_name":"aac"}],"format":{"duration":"%s"}}\n' "$d" ;;
  */ffmpeg)
    in=""; prev=""; for a in "$@"; do [ "$prev" = -i ] && in="$a"; prev="$a"; done
    echo "ffmpeg $in" >> "$CALLS"
    case "$in" in *ffmpegfail*) echo "fake ffmpeg error: invalid data" >&2; exit 1 ;; esac
    out="$(map "$last")"; head -c 1024 /dev/zero > "$out" ;;
  *) exit 1 ;;
esac
EOF
printf '#!/usr/bin/env bash\necho "rclone $*" >> "$CALLS"\n' > "$BIN/rclone"
printf '#!/usr/bin/env bash\nexit 0\n' > "$BIN/mountpoint"
printf '#!/usr/bin/env bash\nprintf "Avail\\n999999999\\n"\n' > "$BIN/df"
chmod +x "$BIN"/*

# run [VAR=value ...]: one convert run on the stubbed library; output in $T/out.log, exit code in RC
run() {
  : > "$CALLS"
  env PATH="$BIN:$PATH" MEDIA_REMOTE=test-remote: MOUNT="$MNT" WORK="$WRK" CALLS="$CALLS" \
    FAKE_MOUNT="$MNT" FAKE_WORK="$WRK" "$@" bash oracle-vm/convert-library.sh convert > "$T/out.log" 2>&1
  RC=$?
}
FAIL=0
check() { local name="$1"; shift; if "$@"; then echo "ok    $name"; else echo "FAIL  $name"; FAIL=1; fi; }
rows() { [ "$(grep -c . "$1")" -eq "$2" ]; }
has() { grep -qF -- "$2" "$1"; }
no_upload_of() { ! grep '^rclone' "$CALLS" | grep -qF -- "$1"; }
D="Shows/Show (2010)/Season 01"

echo "--- run 1: two bad titles among good ones"
run
check "run 1 exits 0" [ "$RC" -eq 0 ]
check "run 1 reaches the end" has "$T/out.log" "finished:"
check "both good titles are in state.tsv" rows "$WRK/state.tsv" 2
check "the title after the failures was converted" has "$WRK/state.tsv" "$D/E04 good.mkv"
check "two titles are in failed.tsv" rows "$WRK/failed.tsv" 2
check "duration mismatch recorded" has "$WRK/failed.tsv" "$D/E02 badlen.mkv"$'\t'"duration mismatch"
check "ffmpeg error recorded" has "$WRK/failed.tsv" "$D/E03 ffmpegfail.mkv"$'\t'"ffmpeg failed"
check "ffmpeg log kept for the failed title" test -s "$WRK/failed-logs/Shows_Show__2010__Season_01_E03_ffmpegfail.mkv.log"
check "nothing uploaded or moved for failed titles" no_upload_of "badlen"
check "nothing uploaded or moved for failed titles (2)" no_upload_of "ffmpegfail"
check "summary names the failures" has "$T/out.log" "2 title(s) failed in this run"
[ "$FAIL" -eq 0 ] || { echo "--- run 1 output"; cat "$T/out.log"; }

echo "--- run 2: failed titles are skipped"
run
check "run 2 exits 0" [ "$RC" -eq 0 ]
check "run 2 runs no ffmpeg at all" bash -c '! grep -q "^ffmpeg" "$0"' "$CALLS"
check "run 2 says 2 skipped because they failed before" has "$T/out.log" "2 skipped because they failed before"

echo "--- run 3: RETRY_FAILED=1 tries them again, no duplicate rows"
run RETRY_FAILED=1
check "run 3 exits 0" [ "$RC" -eq 0 ]
check "run 3 retried the failed titles" has "$CALLS" "ffmpeg /media-enc/$D/E03 ffmpegfail.mkv"
check "failed.tsv still has 2 rows" rows "$WRK/failed.tsv" 2

echo "--- run 4: a retried title that now converts leaves failed.tsv"
run RETRY_FAILED=1 FAKE_BADLEN_DURATION=300
check "run 4 exits 0" [ "$RC" -eq 0 ]
check "the fixed title is in state.tsv" has "$WRK/state.tsv" "$D/E02 badlen.mkv"
check "only the ffmpeg failure is left in failed.tsv" rows "$WRK/failed.tsv" 1

echo "--- run 5: MAX_FAILURES=1 stops the run on the first failure"
run RETRY_FAILED=1 MAX_FAILURES=1
check "run 5 exits non-zero" [ "$RC" -ne 0 ]
check "run 5 says why it stopped" has "$T/out.log" "failed in a row"

echo "--- run 6: a bad MAX_FAILURES is refused"
run MAX_FAILURES=0
check "MAX_FAILURES=0 is refused" has "$T/out.log" "MAX_FAILURES must be a whole number"
run MAX_FAILURES=00
check "MAX_FAILURES=00 exits non-zero" [ "$RC" -ne 0 ]
check "MAX_FAILURES=00 is refused" has "$T/out.log" "MAX_FAILURES must be a whole number"

echo "--- run 7: a manual skipped row in state.tsv is honoured"
head -c 4096 /dev/zero > "$MNT/$D/E05 manual.mkv"
printf '%s\tskipped\t%s\tmanual-skip\t-\n' "$D/E05 manual.mkv" "$(date -Is)" >> "$WRK/state.tsv"
run
check "run 7 exits 0" [ "$RC" -eq 0 ]
check "no ffmpeg call for the skipped title" bash -c '! grep -qF "E05 manual" "$0"' "$CALLS"
check "nothing uploaded or moved for the skipped title" no_upload_of "E05 manual"
check "the skipped row is still in state.tsv" has "$WRK/state.tsv" "$D/E05 manual.mkv"$'\t'"skipped"
check "the skipped title is not in failed.tsv" bash -c '! grep -qF "E05 manual" "$0"' "$WRK/failed.tsv"

echo "--- run 8: no command prints the help text"
env PATH="$BIN:$PATH" bash oracle-vm/convert-library.sh > "$T/out.log" 2>&1; RC=$?
check "no command exits 2" [ "$RC" -eq 2 ]
check "help text shows the usage" has "$T/out.log" "Usage (on the VM"
check "help text lists the settings" has "$T/out.log" "MAX_FAILURES   stop after"
check "help text lists TRUST_STREAM_DURATION" has "$T/out.log" "TRUST_STREAM_DURATION  1 = check"
check "help text stops before the code" bash -c '! grep -q "^set -euo pipefail" "$0"' "$T/out.log"

echo "--- run 9: a complete file with a wrong duration tag (TRUST_STREAM_DURATION)"
head -c 4096 /dev/zero > "$MNT/$D/E06 badlen tag.mkv"
run
check "run 9a exits 0" [ "$RC" -eq 0 ]
check "by default the wrong tag still fails the check" has "$WRK/failed.tsv" "$D/E06 badlen tag.mkv"$'\t'"duration mismatch"
check "nothing uploaded for it by default" no_upload_of "E06 badlen"
run RETRY_FAILED=1 TRUST_STREAM_DURATION=1
check "run 9b exits 0" [ "$RC" -eq 0 ]
check "run 9b logs the real length" has "$T/out.log" "real length 300.000 s (container tag 652 s)"
check "the title is converted" has "$WRK/state.tsv" "$D/E06 badlen tag.mkv"
check "the MP4 was uploaded" bash -c 'grep "^rclone copyto" "$0" | grep -qF "E06 badlen tag.mp4"' "$CALLS"
check "the title left failed.tsv" bash -c '! grep -qF "E06 badlen" "$0"' "$WRK/failed.tsv"
run TRUST_STREAM_DURATION=yes
check "a bad TRUST_STREAM_DURATION exits non-zero" [ "$RC" -ne 0 ]
check "a bad TRUST_STREAM_DURATION is refused" has "$T/out.log" "TRUST_STREAM_DURATION must be 0 or 1"

[ "$FAIL" -eq 0 ] && echo "convert-library.sh: all checks passed" || { echo "--- last output"; cat "$T/out.log"; }
exit $FAIL
