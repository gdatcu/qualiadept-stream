#!/usr/bin/env bash
# Progress of the library conversion started with run-convert.sh. Read-only, safe at any time.
# A VM helper: copy it to ~/convert-status.sh. Run: bash ~/convert-status.sh
# Done when the last lines say "finished:" and the MKV count only has the titles kept as MKV on purpose.
W=/opt/streaming/jellyfin/cache/convert
echo "--- last lines:"; tail -n 4 ~/convert.log
echo "--- done so far:"; cut -f2 "$W/state.tsv" | sort | uniq -c
echo "--- failed (stay MKV):"; cut -f1,2 "$W/failed.tsv" 2>/dev/null
echo "--- MKVs still in the library (0 = all converted; skipped and failed titles stay MKV):"; (cd /mnt/media-enc && find Movies Shows -type f -iname '*.mkv' | wc -l)
echo "--- running:"; tmux ls 2>/dev/null || echo "NOT RUNNING"
date
