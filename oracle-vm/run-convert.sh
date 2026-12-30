#!/usr/bin/env bash
# Starts the library conversion (oracle-vm/convert-library.sh) with the settings that work on this
# VM, and logs to ~/convert.log. A VM helper: copy it to ~/run-convert.sh, next to ~/convert-library.sh.
#   - writes through the encrypted remote with the read-write Drive remote (gdrive-rw); the
#     mounts themselves are read-only
#   - PRESET=veryfast, 4 threads: ~4 min per 20-min DVD short (30 Dec 2026), MP4 smaller than the source
#   - bitmap subtitles dropped (the original MKV, kept in _replaced-mkv/, still has them)
#   - Drive uploads in 256M chunks and throttled, against the HTTP 429 "automated queries" block
# Start it from the normal ssh shell (not inside tmux), in the background:
#   tmux new -d -s convert 'bash ~/run-convert.sh; exec bash'
# Progress: bash ~/convert-status.sh. Optional argument: a folder or file to convert only that.
# To leave a title as MKV, add a "skipped" row to state.tsv (see README, "Adding Movies & Series").
set -uo pipefail
export MEDIA_REMOTE="media-crypt,remote='gdrive-rw:qualiadept_stream/media-enc':"
export BITMAP_SUBS=drop PRESET=veryfast THREADS=4
export RCLONE_DRIVE_CHUNK_SIZE=256M RCLONE_TPSLIMIT=2 RCLONE_TPSLIMIT_BURST=1 RCLONE_DRIVE_PACER_MIN_SLEEP=500ms RCLONE_RETRIES=10 RCLONE_RETRIES_SLEEP=60s RCLONE_LOW_LEVEL_RETRIES=20
bash ~/convert-library.sh convert "$@" 2>&1 | tee -a ~/convert.log
