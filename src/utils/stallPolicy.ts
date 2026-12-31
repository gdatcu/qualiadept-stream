/**
 * When a playback stall may count as a bandwidth problem (adaptive quality), and when a lower quality
 * ceiling may be remembered for the rest of the tab session.
 *
 * Seen 31 Dec 2026: a seek in a Direct Play MP4 on a cold Google Drive mount takes ~6 s (rclone reads
 * that part of the file for the first time). That is server latency, not the viewer's bandwidth, so it
 * must never lower the quality or lock the whole tab session to a 480p transcode.
 */

/** Stalls right after any manual seek are ignored for this long. */
export const SEEK_GRACE_MS = 3_000;

/** In Direct Play, a seek gets up to this long to resume (`playing`) before a stall counts. */
export const DIRECT_PLAY_SEEK_GRACE_MS = 15_000;

export interface SeekGraceInput {
  now: number;
  /** Time of the last `seeking` event (0 = no seek yet). */
  lastSeekTs: number;
  /** True when the browser plays the file itself, false for an HLS transcode. */
  isDirectPlay: boolean;
  /** True once playback resumed (`playing`) after the last seek. */
  seekSettled: boolean;
}

/** True while a stall right after a manual seek must not count as a bandwidth stall. */
export function isInSeekGrace({ now, lastSeekTs, isDirectPlay, seekSettled }: SeekGraceInput): boolean {
  if (lastSeekTs <= 0) return false;
  const sinceSeek = now - lastSeekTs;
  if (sinceSeek < SEEK_GRACE_MS) return true;
  return isDirectPlay && !seekSettled && sinceSeek < DIRECT_PLAY_SEEK_GRACE_MS;
}

/**
 * A lower quality ceiling is remembered only for a real bandwidth stall in a transcoded (HLS) stream
 * that had started playing. A Direct Play stall is Drive or server latency and is never remembered.
 */
export function shouldRecordStableCeiling({
  hasStartedPlaying,
  isDirectPlay,
}: {
  hasStartedPlaying: boolean;
  isDirectPlay: boolean;
}): boolean {
  return hasStartedPlaying && !isDirectPlay;
}

/** In Direct Play, the proactive low-buffer step-down waits this long after a seek. */
export const DIRECT_PLAY_LOW_BUFFER_AFTER_SEEK_MS = 30_000;

/**
 * Whether a low forward buffer (no stall yet) may lower the quality. In Direct Play the browser
 * refills its buffer from the file itself: right after a seek on a cold Drive file the cushion stays
 * low for a while although playback runs (seen 31 Dec 2026 on Hog Wild: playing again 4 s after a
 * seek to 15:30, then "low buffer cushion" switched it to a 720p transcode). Real stalls still count.
 */
export function allowLowBufferStepDown({
  now,
  lastSeekTs,
  isDirectPlay,
}: {
  now: number;
  lastSeekTs: number;
  isDirectPlay: boolean;
}): boolean {
  if (!isDirectPlay || lastSeekTs <= 0) return true;
  return now - lastSeekTs >= DIRECT_PLAY_LOW_BUFFER_AFTER_SEEK_MS;
}
